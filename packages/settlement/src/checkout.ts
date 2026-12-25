/**
 * Hosted checkout (doc 03, "Activation: one signature", "Plan changes", "One-off purchases").
 *
 * One flow for three kinds of session:
 *
 *   subscribe  [init authority] + subscribe + first pull (the base fee)
 *   change     subscribe to the new plan + the prorated first pull + cancel the
 *              old subscription, signed by the wallet that pays for the old plan
 *   topup      a plain token transfer to the merchant with a reference key
 *
 * In every case the server builds the transaction with the puller as fee payer
 * (the customer needs no SOL), the wallet signs it without broadcasting, and the
 * server checks it is byte for byte what it built, co-signs, records the
 * attempt, and broadcasts. On confirmation the subscription activates (and the
 * one it replaces winds down), or the purchased balance is granted, and the
 * invoice and payment are written.
 *
 * The session id is the only credential the checkout routes take, like a
 * payment link, so it is long and random.
 */

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { describePeriod, formatBaseUnits, formatQty, qty } from "@usenummo/core";
import {
  activateSubscription,
  cancellationEnd,
  type CheckoutTerms,
  checkoutTerms,
  clock,
  type CustomerCtx,
  type Db,
  describeDiscount,
  type DiscountTerms,
  discountAmount,
  emit,
  endSubscription,
  type Env,
  findDiscount,
  grantTopUp,
  inCustomerTx,
  isAutopay,
  isPaid,
  LIVE_STATUSES,
  liveSubscriptions,
  newId,
  NummoError,
  quotePlanChange,
  repriceCheckout,
  requireTrial,
  reserveDiscount,
  schema,
  type Scope,
  settleDiscount,
  trialCharge,
} from "@usenummo/db";
import { ActivationRejected, type ActivationInput, type Chain, type OnchainSubscription } from "@usenummo/solana";
import type { Chains } from "./chains.ts";
import { describeFailure, outcomeOf, waitForOutcome } from "./confirm.ts";
import type { SettlementSettings } from "./settings.ts";

const { checkoutSessions, envSettings, features, invoiceLines, invoices, orgs, payments, plans, planVersions, settlementAttempts, subscriptions } = schema;

type Session = typeof checkoutSessions.$inferSelect;
type PlanVersion = typeof planVersions.$inferSelect;

async function loadSession(db: Db, id: string) {
  const [row] = await db
    .select({ s: checkoutSessions, pv: planVersions, org: orgs })
    .from(checkoutSessions)
    .leftJoin(planVersions, eq(planVersions.id, checkoutSessions.planVersionId))
    .innerJoin(orgs, eq(orgs.id, checkoutSessions.orgId))
    .where(eq(checkoutSessions.id, id));
  if (!row) throw new NummoError("checkout_not_found", "checkout not found");
  return row;
}

function chainFor(chains: Chains, scope: Scope): Chain {
  const c = chains[scope.env];
  if (!c) throw new NummoError("settlement_unavailable", `settlement is not configured for the ${scope.env} environment`);
  return c;
}

const scopeOf = (s: Session): Scope => ({ orgId: s.orgId, env: s.env });

/** Mark an open session past its expiry as expired, and drop its pending subscription. */
async function expireIfDue(db: Db, s: Session, now: Date): Promise<Session> {
  if (s.status !== "open" || s.expiresAt > now) return s;
  await inCustomerTx(
    db,
    scopeOf(s),
    s.customerId,
    async (ctx) => {
      const [u] = await ctx.tx
        .update(checkoutSessions)
        .set({ status: "expired" })
        .where(and(eq(checkoutSessions.id, s.id), eq(checkoutSessions.status, "open")))
        .returning();
      if (u && s.subscriptionId) await endSubscription(ctx, s.subscriptionId, "checkout_expired");
    },
    { create: false },
  );
  return { ...s, status: "expired" };
}

/** The subscription a change replaces, with its plan version. */
async function replacedRow(db: Db, s: Session) {
  if (!s.replacesSubscriptionId) return null;
  const [row] = await db
    .select({ sub: subscriptions, pv: planVersions })
    .from(subscriptions)
    .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
    .where(eq(subscriptions.id, s.replacesSubscriptionId));
  return row ?? null;
}

/** What the checkout page shows. Price, period and ceiling are read from the chain, not our database. */
export async function getCheckout(db: Db, chains: Chains, id: string, now = new Date()) {
  const row = await loadSession(db, id);
  const s = await expireIfDue(db, row.s, now);
  const chain = chainFor(chains, scopeOf(s));
  const pv = row.pv;
  const plan = pv?.onchainPlanPda ? await chain.getPlan(pv.onchainPlanPda) : null;
  const old = s.kind === "change" ? await replacedRow(db, s) : null;
  const proration = s.proration as { credit: string } | null;
  let feature: { id: string; name: string | null } | null = null;
  if (s.kind === "topup" && s.featureId) {
    const [f] = await db
      .select({ id: features.id, name: features.name })
      .from(features)
      .where(and(eq(features.orgId, s.orgId), eq(features.env, s.env), eq(features.id, s.featureId)));
    feature = f ?? { id: s.featureId, name: null };
  }
  const discount = s.discount as DiscountTerms | null;
  const trial = pv && s.trialHours !== null ? { hours: s.trialHours, firstCharge: formatBaseUnits(trialCharge(pv, s.trialHours, discount).due) } : null;
  // What the subscription says once there is one; the trial started when the chain says it did.
  const [started] = trial && s.status === "completed" && s.subscriptionId ? await db.select({ at: subscriptions.trialEndsAt }).from(subscriptions).where(eq(subscriptions.id, s.subscriptionId)) : [];
  const [codes] = await db
    .select({ any: sql<boolean>`jsonb_array_length(${envSettings.discounts}) > 0` })
    .from(envSettings)
    .where(and(eq(envSettings.orgId, s.orgId), eq(envSettings.env, s.env)));
  return {
    id: s.id,
    kind: s.kind,
    status: s.status,
    merchant: row.org.name,
    plan: pv ? { id: pv.planId, name: pv.name, version: pv.version } : null,
    network: chain.network,
    mint: chain.mint,
    firstCharge: formatBaseUnits(s.amount),
    /** The plan's own price per period, before any discount. */
    base: pv ? formatBaseUnits(pv.baseAmount) : null,
    /** Nothing is charged now: the merchant charges amounts up to the on-chain ceiling as they come up. */
    autopay: pv ? isAutopay(pv) : false,
    /**
     * Nothing is charged now; `firstCharge` is pulled when the trial ends. The
     * trial starts at signing, so until then `endsAt` is where it would end now.
     */
    trial: trial ? { ...trial, endsAt: (started?.at ?? new Date(now.getTime() + trial.hours * 3_600_000)).toISOString() } : null,
    discount: discount && pv ? { code: discount.code, percentOff: discount.percentOff, periods: discount.periods, amount: formatBaseUnits(discountAmount(discount, pv.baseAmount, 0)), carried: discount.carried ?? false } : null,
    /** Whether to offer a box for a discount code. */
    acceptsDiscount: s.kind !== "topup" && s.status === "open" && (pv?.baseAmount ?? 0n) > 0n && (codes?.any ?? false),
    onchain: plan
      ? {
          address: plan.address,
          ceiling: formatBaseUnits(plan.amount),
          periodHours: plan.periodHours,
          period: describePeriod(plan.periodHours),
          status: plan.status,
        }
      : null,
    change: old
      ? {
          from: { id: old.pv.planId, name: old.pv.name, version: old.pv.version },
          credit: formatBaseUnits(BigInt(proration?.credit ?? "0")),
        }
      : null,
    // The reference key rides on the transfer so the payment can be found on-chain (Solana Pay convention).
    topup: s.kind === "topup" ? { feature, quantity: s.quantity === null ? null : formatQty(qty(s.quantity)), payTo: s.payTo, reference: s.reference } : null,
    /** A change must be signed by the wallet that pays for the current plan. */
    requiredWallet: s.kind === "change" ? s.wallet : null,
    wallet: s.wallet,
    signature: s.signature,
    error: s.error,
    successUrl: s.status === "completed" ? s.successUrl : null,
    expiresAt: s.expiresAt.toISOString(),
  };
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Refuse a second paid plan of the same kind (one main plan, one version of each
 * add-on). `attach` turns that into a plan change, but two checkouts can be
 * opened while the customer still has neither plan, and both would charge.
 */
async function refuseSecondPlan(ctx: CustomerCtx, s: Session, pv: PlanVersion) {
  const [plan] = await ctx.tx.select().from(plans).where(and(eq(plans.orgId, pv.orgId), eq(plans.env, pv.env), eq(plans.id, pv.planId)));
  const conflicts = (other: { planId: string; isAddon: boolean }) => (plan!.isAddon ? other.planId === pv.planId : !other.isAddon);

  if (s.kind === "subscribe") {
    const live = (await liveSubscriptions(ctx)).find(
      (l) => l.sub.id !== s.subscriptionId && isPaid(l.pv) && l.sub.subscriptionPda && conflicts({ planId: l.pv.planId, isAddon: l.plan.isAddon }),
    );
    if (live) {
      throw new NummoError("plan_change_blocked", `You already pay for ${live.pv.name ?? live.pv.planId}. Change that plan from your billing page instead of subscribing again.`);
    }
  }
  const submitted = await ctx.tx
    .select({ planId: planVersions.planId, isAddon: plans.isAddon })
    .from(checkoutSessions)
    .innerJoin(planVersions, eq(planVersions.id, checkoutSessions.planVersionId))
    .innerJoin(plans, and(eq(plans.orgId, planVersions.orgId), eq(plans.env, planVersions.env), eq(plans.id, planVersions.planId)))
    .where(
      and(
        eq(checkoutSessions.orgId, ctx.scope.orgId),
        eq(checkoutSessions.env, ctx.scope.env),
        eq(checkoutSessions.customerId, ctx.customerId),
        eq(checkoutSessions.status, "submitted"),
        inArray(checkoutSessions.kind, ["subscribe", "change"]),
        ne(checkoutSessions.id, s.id),
      ),
    );
  if (submitted.some(conflicts)) {
    throw new NummoError("plan_change_blocked", "Another checkout for this account is being confirmed. Try again in a minute.");
  }
}

/**
 * The program keeps one record per plan and wallet, and an ended one stays at
 * its address, so a returning customer's old record has to be closed before
 * they can subscribe again. That happens in the same transaction, under the
 * same single signature. Refuses with a reason when the program would.
 */
async function closeOldRecord(db: Db, chain: Chain, env: Env, existing: OnchainSubscription, now: Date): Promise<NonNullable<ActivationInput["closeExisting"]>> {
  let reason: "expired" | "abandoned";
  if (existing.expiresAt && existing.expiresAt <= now) {
    reason = "expired";
  } else if (existing.expiresAt) {
    const ends = `${existing.expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    throw new NummoError("wallet_not_ready", `This wallet's cancelled subscription to this plan runs until ${ends}. Subscribe again after that, or use another wallet.`);
  } else {
    const authority = await chain.getAuthority(existing.subscriber);
    const abandoned = !authority || authority.initId !== existing.initId;
    // Only the wallet that paid an abandoned record's rent may close it.
    if (!abandoned || existing.payer !== chain.pullerAddress) {
      throw new NummoError("wallet_not_ready", "This wallet already has a subscription to this plan. Use another wallet.");
    }
    reason = "abandoned";
  }
  // The new record takes over the old one's address. A subscription of ours that still points there is
  // over on-chain; end it now, so that it cannot be mistaken for the new one and charged.
  const old = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.env, env), eq(subscriptions.wallet, existing.subscriber), eq(subscriptions.subscriptionPda, existing.address), inArray(subscriptions.status, [...LIVE_STATUSES])));
  for (const o of old) {
    await inCustomerTx(db, { orgId: o.orgId, env }, o.customerId, (ctx) => endSubscription(ctx, o.id, reason === "expired" ? (o.replacedBy ? "replaced" : "canceled") : "authority_closed"), { create: false });
  }
  return { reason, payer: existing.payer };
}

/** Build the transaction for the connected wallet. Returns it unsigned, base64. */
export async function prepareCheckoutTransaction(db: Db, chains: Chains, id: string, wallet: string, now = new Date()) {
  const row = await loadSession(db, id);
  const s = await expireIfDue(db, row.s, now);
  if (s.status !== "open") throw new NummoError("checkout_closed", `this checkout is ${s.status}`);
  const chain = chainFor(chains, scopeOf(s));
  if (chain.network !== "fake" && !BASE58.test(wallet)) {
    throw new NummoError("invalid_request", "wallet must be a base58 Solana address");
  }

  if (s.kind === "topup") return prepareTopUp(db, chain, s, wallet);

  const pv = row.pv!;
  const plan = pv.onchainPlanPda ? await chain.getPlan(pv.onchainPlanPda) : null;
  if (!plan || plan.status !== "active" || plan.amount !== pv.ceilingAmount) {
    throw new NummoError("checkout_closed", "the on-chain plan for this checkout is missing or no longer active");
  }

  if (s.kind === "change" && wallet !== s.wallet) {
    throw new NummoError("wrong_wallet", `Sign with the wallet that pays for your current plan: ${s.wallet}`);
  }
  await withTerms(db, s, pv, wallet, async (ctx) => {
    await refuseSecondPlan(ctx, s, pv);
    await checkTerms(ctx, s, pv, wallet);
  });

  let amount = s.amount;
  let cancel: { plan: string } | undefined;
  let proration = s.proration;
  let discount = s.discount;
  if (s.kind === "change") {
    const quoted = await quoteChange(db, s, pv);
    amount = quoted.amount;
    proration = quoted.proration;
    discount = quoted.discount;
    cancel = quoted.cancel;
  }

  const balance = await chain.getTokenBalance(wallet);
  if (balance === null) throw new NummoError("wallet_not_ready", "This wallet has no USDC account. Receive some USDC first.");
  if (balance < amount) {
    throw new NummoError("wallet_not_ready", `This wallet holds ${formatBaseUnits(balance)} USDC; ${formatBaseUnits(amount)} USDC is due now.`);
  }
  const existing = await chain.getSubscription(await chain.findSubscriptionAddress(plan.address, wallet));
  // One subscription per plan per wallet (doc 03, fact 10).
  const closeExisting = existing ? await closeOldRecord(db, chain, s.env, existing, now) : undefined;

  const built = await chain.buildActivation({ plan, subscriber: wallet, firstPull: amount, cancel, closeExisting });
  const [stored] = await db
    .update(checkoutSessions)
    .set({ wallet, amount, proration, discount, message: built.message, lastValidBlockHeight: built.lastValidBlockHeight, error: null })
    // For the terms read above: a code entered in another tab meanwhile makes this transaction wrong.
    .where(and(eq(checkoutSessions.id, id), eq(checkoutSessions.status, "open"), s.kind === "change" ? sameTerms(s) : and(sameTerms(s), eq(checkoutSessions.amount, s.amount))))
    .returning({ id: checkoutSessions.id });
  if (!stored) {
    const [cur] = await db.select({ status: checkoutSessions.status }).from(checkoutSessions).where(eq(checkoutSessions.id, id));
    if (cur?.status === "open") throw new NummoError("activation_rejected", "The price of this checkout just changed. Review it and sign again.");
    throw new NummoError("checkout_closed", "this checkout was already submitted");
  }
  return {
    transaction: built.transaction,
    createsAuthority: built.createsAuthority,
    amount: formatBaseUnits(amount),
    lastValidBlockHeight: built.lastValidBlockHeight.toString(),
  };
}

/** The session still has the discount and trial it was read with. */
const sameTerms = (s: Session) =>
  and(
    sql`${checkoutSessions.discount} is not distinct from ${s.discount === null ? null : JSON.stringify(s.discount)}::jsonb`,
    sql`${checkoutSessions.trialHours} is not distinct from ${s.trialHours}::int`,
  );

/** Whether the checkout's code and trial are still this customer's to use. `reserve` takes the code's use, for a transaction about to be sent. */
async function checkTerms(ctx: CustomerCtx, s: Session, pv: PlanVersion, wallet: string, opts: { reserve?: boolean } = {}) {
  if (s.trialHours !== null) await requireTrial(ctx, s, wallet, pv.planId, { lock: opts.reserve });
  const discount = s.discount as DiscountTerms | null;
  if (!discount) return;
  if (opts.reserve) await reserveDiscount(ctx, discount, pv, s.subscriptionId!);
  else if (!discount.carried) await findDiscount(ctx, discount.code, pv, s.subscriptionId);
}

/**
 * Run a check of the checkout's terms. If the code or the trial can no longer be
 * used, take it off the checkout and say so: the page then shows the new price,
 * and nothing is signed until the customer has seen it.
 */
async function withTerms(db: Db, s: Session, pv: PlanVersion, wallet: string, fn: (ctx: CustomerCtx) => Promise<void>) {
  try {
    await inCustomerTx(db, scopeOf(s), s.customerId, fn, { create: false });
  } catch (e) {
    const lost = e instanceof NummoError && (e.code === "trial_not_available" || e.code === "discount_not_available") ? e : null;
    if (!lost) throw e;
    const terms = await inCustomerTx(
      db,
      scopeOf(s),
      s.customerId,
      async (ctx): Promise<CheckoutTerms | null> => {
        const [cur] = await ctx.tx.select().from(checkoutSessions).where(eq(checkoutSessions.id, s.id));
        if (cur!.status !== "open") return null;
        const kept = { trialHours: cur!.trialHours, discount: cur!.discount as DiscountTerms | null };
        const next = await checkoutTerms(ctx, cur!, pv, lost.code === "trial_not_available" ? { ...kept, trialHours: null } : { ...kept, discount: null });
        await repriceCheckout(ctx, cur!, next);
        return next;
      },
      { create: false },
    );
    if (!terms) throw lost;
    const due = `${formatBaseUnits(terms.amount)} USDC is due today`;
    throw new NummoError(lost.code, `${lost.message} Without it, ${terms.trialHours !== null ? "nothing is due today" : due}. Sign again to go on.`, lost.details);
  }
}

/**
 * Re-price a plan change at signing time: the credit shrinks as the old period
 * runs on, and the old subscription may have changed since `attach`.
 */
async function quoteChange(db: Db, s: Session, pv: PlanVersion) {
  return inCustomerTx(
    db,
    scopeOf(s),
    s.customerId,
    async (ctx) => {
      const terms = await checkoutTerms(ctx, s, pv, { trialHours: null, discount: s.discount as DiscountTerms | null });
      const old = (await liveSubscriptions(ctx)).find((l) => l.sub.id === s.replacesSubscriptionId)!;
      // Already cancelled on-chain (from the portal or a wallet): nothing to cancel again.
      return { ...terms, cancel: old.sub.cancelAt ? undefined : { plan: old.pv.onchainPlanPda! } };
    },
    { create: false },
  );
}

async function prepareTopUp(db: Db, chain: Chain, s: Session, wallet: string) {
  const balance = await chain.getTokenBalance(wallet);
  if (balance === null) throw new NummoError("wallet_not_ready", "This wallet has no USDC account. Receive some USDC first.");
  if (balance < s.amount) {
    throw new NummoError("wallet_not_ready", `This wallet holds ${formatBaseUnits(balance)} USDC; the top-up is ${formatBaseUnits(s.amount)} USDC.`);
  }
  if ((await chain.getTokenBalance(s.payTo!)) === null) {
    throw new NummoError("checkout_closed", "the merchant's wallet cannot receive USDC yet");
  }
  const built = await chain.buildTransfer({ from: wallet, to: s.payTo!, amount: s.amount, reference: s.reference! });
  const [stored] = await db
    .update(checkoutSessions)
    .set({ wallet, message: built.message, lastValidBlockHeight: built.lastValidBlockHeight, error: null })
    .where(and(eq(checkoutSessions.id, s.id), eq(checkoutSessions.status, "open")))
    .returning({ id: checkoutSessions.id });
  if (!stored) throw new NummoError("checkout_closed", "this checkout was already submitted");
  return {
    transaction: built.transaction,
    createsAuthority: false,
    amount: formatBaseUnits(s.amount),
    lastValidBlockHeight: built.lastValidBlockHeight.toString(),
  };
}

/**
 * Take the wallet-signed transaction, verify it, co-sign, record, broadcast,
 * and wait briefly for confirmation. If it is still in flight when the wait
 * ends, the worker finishes the job.
 */
export async function submitCheckout(db: Db, chains: Chains, settings: SettlementSettings, id: string, signedTransaction: string) {
  const row = await loadSession(db, id);
  const s = row.s;
  if (s.status !== "open") throw new NummoError("checkout_closed", `this checkout is ${s.status}`);
  if (!s.message || !s.wallet || s.lastValidBlockHeight === null) {
    throw new NummoError("invalid_request", "connect a wallet and request the transaction first");
  }
  const chain = chainFor(chains, scopeOf(s));
  if ((await chain.getBlockHeight()) > s.lastValidBlockHeight) {
    throw new NummoError("activation_rejected", "The transaction expired before it was signed. Sign again.");
  }

  let prepared;
  try {
    prepared = await chain.cosign(signedTransaction, s.message, s.wallet, s.lastValidBlockHeight);
  } catch (e) {
    if (e instanceof ActivationRejected) throw new NummoError("activation_rejected", e.message);
    throw e;
  }

  // Record before broadcasting. The conditional update makes a double submit lose the race cleanly, and
  // so does a transaction that was replaced meanwhile: a second tab may have asked for one with another
  // wallet or price, and the session would then describe a payment nobody is making.
  const record = async (ctx: CustomerCtx) => {
    const [u] = await ctx.tx
      .update(checkoutSessions)
      .set({ status: "submitted", signature: prepared.signature, error: null })
      .where(and(eq(checkoutSessions.id, id), eq(checkoutSessions.status, "open"), eq(checkoutSessions.message, s.message!)))
      .returning();
    if (!u) {
      const [cur] = await ctx.tx.select({ status: checkoutSessions.status }).from(checkoutSessions).where(eq(checkoutSessions.id, id));
      if (cur?.status === "open") throw new NummoError("activation_rejected", "This checkout was opened again somewhere else. Sign again.");
      throw new NummoError("checkout_closed", "this checkout was already submitted");
    }
    // What `prepare` checked may have changed while the wallet was signing.
    if (row.pv && s.kind !== "topup") {
      await refuseSecondPlan(ctx, s, row.pv);
      if (s.kind === "change") {
        const old = (await liveSubscriptions(ctx)).find((l) => l.sub.id === s.replacesSubscriptionId);
        if (!old) throw new NummoError("checkout_closed", "the plan this checkout replaces is no longer active");
        await quotePlanChange(ctx, old, row.pv, s.discount as DiscountTerms | null); // refuses while the old plan has a payment open
      }
      await checkTerms(ctx, s, row.pv, s.wallet!, { reserve: true });
    }
    const [{ n }] = (await ctx.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(settlementAttempts)
      .where(eq(settlementAttempts.checkoutSessionId, id))) as [{ n: number }];
    await ctx.tx.insert(settlementAttempts).values({
      id: newId("att"),
      ...scopeOf(s),
      subscriptionId: s.subscriptionId,
      checkoutSessionId: id,
      attempt: n + 1,
      signature: prepared.signature,
      amount: s.amount,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      createdAt: ctx.now,
    });
  };
  if (row.pv) await withTerms(db, s, row.pv, s.wallet, record);
  else await inCustomerTx(db, scopeOf(s), s.customerId, record, { create: false });

  const sent = await chain.send(prepared);
  const outcome =
    !sent.ok && sent.definite
      ? { state: "failed" as const, error: sent.error }
      : await waitForOutcome(chain, prepared.signature, prepared.lastValidBlockHeight, settings.confirmWaitMs, settings.pollMs);
  await settleCheckoutAttempt(db, chain, id, prepared.signature, outcome);
  return getCheckout(db, chains, id);
}

export type CheckoutReport = { attempted: number; errors: { sessionId: string; error: string }[] };

/**
 * Worker: finish checkouts whose transaction was still in flight when the
 * request returned, and expire abandoned ones. One session's trouble (or one
 * environment's: pass `only`) never holds up the others.
 */
export async function resolveSubmittedCheckouts(db: Db, chains: Chains, now = clock.now(), only?: Env): Promise<CheckoutReport> {
  const report: CheckoutReport = { attempted: 0, errors: [] };
  const inEnv = only ? eq(checkoutSessions.env, only) : undefined;
  const rows = await db.select().from(checkoutSessions).where(and(eq(checkoutSessions.status, "submitted"), inEnv));
  for (const s of rows) {
    const chain = chains[s.env];
    if (!chain || !s.signature) continue;
    report.attempted++;
    try {
      const [att] = await db.select().from(settlementAttempts).where(eq(settlementAttempts.signature, s.signature));
      if (!att) continue;
      await settleCheckoutAttempt(db, chain, s.id, att.signature, await outcomeOf(chain, att.signature, att.lastValidBlockHeight));
    } catch (e) {
      report.errors.push({ sessionId: s.id, error: (e as Error).message });
    }
  }
  const stale = await db
    .select()
    .from(checkoutSessions)
    .where(and(eq(checkoutSessions.status, "open"), inEnv, sql`${checkoutSessions.expiresAt} <= ${now}`));
  for (const s of stale) {
    try {
      await expireIfDue(db, s, now);
    } catch (e) {
      report.errors.push({ sessionId: s.id, error: (e as Error).message });
    }
  }
  return report;
}

/** How long a confirmed activation waits for its records to show up at our RPC node before we take what it shows. */
const RECORD_WAIT_MS = 10 * 60_000;

/**
 * Apply a known outcome to the submission with this signature. Safe to call
 * twice: only a pending attempt changes, and an outcome that arrives after the
 * customer signed a new transaction is not applied to that one.
 */
async function settleCheckoutAttempt(db: Db, chain: Chain, id: string, signature: string, outcome: Awaited<ReturnType<typeof outcomeOf>>) {
  if (outcome.state === "pending") return;
  const row = await loadSession(db, id);
  const s = row.s;
  if (s.status !== "submitted" || s.signature !== signature || !s.wallet) return;

  // Read the new on-chain records outside the transaction: the new period start anchors our periods,
  // and the replaced subscription's end time is when it stops being collectable.
  let onchain: OnchainSubscription | null = null;
  let oldOnchain: OnchainSubscription | null = null;
  let old: Awaited<ReturnType<typeof replacedRow>> = null;
  if (outcome.state === "confirmed" && s.kind !== "topup") {
    onchain = await chain.getSubscription(await chain.findSubscriptionAddress(row.pv!.onchainPlanPda!, s.wallet));
    if (!onchain) return; // not visible yet at this RPC node; try again next tick
    if (s.kind === "change") {
      old = await replacedRow(db, s);
      oldOnchain = old?.sub.subscriptionPda ? await chain.getSubscription(old.sub.subscriptionPda) : null;
    }
    // A node that has not caught up can show the wallet's previous record at the same address, or the
    // replaced plan before its cancellation. Look again next tick.
    const [att] = await db.select({ createdAt: settlementAttempts.createdAt }).from(settlementAttempts).where(eq(settlementAttempts.signature, signature));
    const sentAt = att!.createdAt.getTime();
    if (clock.now().getTime() - sentAt < RECORD_WAIT_MS) {
      const authority = await chain.getAuthority(s.wallet);
      if (authority?.initId !== onchain.initId || onchain.currentPeriodStart.getTime() < sentAt - RECORD_WAIT_MS) return;
      if (oldOnchain && !oldOnchain.expiresAt) return;
    }
  }

  await inCustomerTx(
    db,
    scopeOf(s),
    s.customerId,
    async (ctx) => {
      const [att] = await ctx.tx
        .select()
        .from(settlementAttempts)
        .where(and(eq(settlementAttempts.signature, signature), eq(settlementAttempts.status, "pending")))
        .for("update");
      if (!att) return;
      const ours = and(eq(checkoutSessions.id, id), eq(checkoutSessions.signature, signature));
      const discount = s.discount as DiscountTerms | null;
      if (s.subscriptionId) await settleDiscount(ctx, discount, s.subscriptionId, outcome.state === "confirmed");

      if (outcome.state !== "confirmed") {
        const error =
          outcome.state === "expired" ? "The transaction expired before it landed. Sign again." : describeFailure(outcome.error);
        await ctx.tx
          .update(settlementAttempts)
          .set({
            status: outcome.state === "expired" ? "expired" : "failed",
            resolvedAt: ctx.now,
            ...(outcome.state === "failed" ? { errorKind: outcome.error.kind, errorCode: outcome.error.code, error: outcome.error.message } : {}),
          })
          .where(eq(settlementAttempts.id, att.id));
        // The customer can try again, with this wallet or another (a change keeps its wallet).
        await ctx.tx
          .update(checkoutSessions)
          .set({ status: "open", signature: null, message: null, error })
          .where(ours);
        return;
      }

      const invoiceId = newId("inv");
      const lines: (typeof invoiceLines.$inferInsert)[] = [];
      let periodStart: Date;

      if (s.kind === "topup") {
        periodStart = ctx.now;
        lines.push({ id: newId("il"), invoiceId, kind: "topup", featureId: s.featureId, quantity: s.quantity, amount: s.amount });
        await grantTopUp(ctx, s.featureId!, s.quantity!, invoiceId);
      } else {
        periodStart = onchain!.currentPeriodStart;
        const credit = BigInt((s.proration as { credit?: string } | null)?.credit ?? "0");
        await activateSubscription(ctx, {
          subscriptionId: s.subscriptionId!,
          wallet: s.wallet!,
          subscriptionPda: onchain!.address,
          periodAnchor: periodStart,
          trialHours: s.trialHours,
          windDown:
            s.kind === "change" && s.replacesSubscriptionId
              ? {
                  subscriptionId: s.replacesSubscriptionId,
                  // The cancel in this transaction set the old record's end; if it was already cancelled, that end stands.
                  // A trial that never charged ends with the trial.
                  cancelAt: oldOnchain?.expiresAt && old ? cancellationEnd(old.sub, oldOnchain.expiresAt) : ctx.now,
                }
              : undefined,
        });
        const base = row.pv!.baseAmount;
        if (s.trialHours !== null || isAutopay(row.pv!)) {
          // Signed, and nothing charged: no invoice. The first one comes when the trial ends, or with the first charge.
          await ctx.tx.update(settlementAttempts).set({ status: "confirmed", onchainPeriodStart: periodStart, resolvedAt: ctx.now }).where(eq(settlementAttempts.id, att.id));
          await ctx.tx.update(checkoutSessions).set({ status: "completed", completedAt: ctx.now }).where(ours);
          return;
        }
        if (base > 0n) lines.push({ id: newId("il"), invoiceId, kind: "base", amount: base });
        const off = discountAmount(discount, base, 0);
        if (off > 0n) lines.push({ id: newId("il"), invoiceId, kind: "discount", description: describeDiscount(discount!), amount: -off });
        if (credit > 0n) lines.push({ id: newId("il"), invoiceId, kind: "proration", amount: -credit });
      }

      await ctx.tx.insert(invoices).values({
        id: invoiceId,
        ...ctx.scope,
        customerId: s.customerId,
        subscriptionId: s.subscriptionId,
        kind: s.kind === "topup" ? "topup" : "activation",
        periodStart,
        total: s.amount,
        amountPaid: s.amount,
        status: "paid",
        paidAt: ctx.now,
      });
      if (lines.length) await ctx.tx.insert(invoiceLines).values(lines);
      if (s.amount > 0n) {
        await ctx.tx.insert(payments).values({
          id: newId("pay"),
          ...ctx.scope,
          customerId: s.customerId,
          subscriptionId: s.subscriptionId,
          invoiceId,
          signature: att.signature,
          amount: s.amount,
          status: outcome.finalized ? "finalized" : "confirmed",
          finalizedAt: outcome.finalized ? ctx.now : null,
          createdAt: ctx.now,
        });
      }
      await ctx.tx
        .update(settlementAttempts)
        .set({ status: "confirmed", invoiceId, onchainPeriodStart: s.kind === "topup" ? null : periodStart, resolvedAt: ctx.now })
        .where(eq(settlementAttempts.id, att.id));
      await ctx.tx.update(checkoutSessions).set({ status: "completed", completedAt: ctx.now }).where(ours);
      const kind = s.kind === "topup" ? "topup" : "activation";
      await emit(ctx.tx, ctx.scope, "invoice.finalized", {
        invoiceId,
        subscriptionId: s.subscriptionId,
        customerId: s.customerId,
        kind,
        total: formatBaseUnits(s.amount),
        ...(s.kind === "topup" ? { featureId: s.featureId, quantity: formatQty(qty(s.quantity!)) } : {}),
      });
      if (s.amount > 0n) {
        await emit(ctx.tx, ctx.scope, "payment.succeeded", {
          invoiceId,
          subscriptionId: s.subscriptionId,
          customerId: s.customerId,
          kind,
          amount: formatBaseUnits(s.amount),
          signature: att.signature,
        });
      }
    },
    { create: false },
  );
}
