/**
 * Plan changes, previews and top-ups (doc 03, "Plan changes" and "One-off
 * purchases"; doc 04, "attach", "Top-ups").
 *
 * On-chain constraints shape all of this:
 * - A different plan is a different on-chain plan, so any change between paid
 *   plans needs the customer's signature.
 * - Ending a subscription at once needs the merchant's key, which the server
 *   never holds. An upgrade therefore cancels the old subscription, which runs
 *   out at its period end; we stop granting from it immediately and only
 *   collect overage already used.
 * - A new subscription's periods start when it is signed, so a downgrade cannot
 *   be signed in advance to start later. It is scheduled, and at the period end
 *   the customer is asked to sign the new plan (or moves to it at once if free).
 */

import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import {
  describePeriod,
  formatBaseUnits,
  formatQty,
  periodAt,
  type Proration,
  prorate,
  divCeil,
  qty,
  topUpQuantity,
} from "@usenummo/core";
import type { DiscountDoc, ModelDoc, PayPerUseDoc, TopUpDoc } from "@usenummo/config";
import type { Db, Scope } from "./client.ts";
import { findPlanVersion } from "./catalog.ts";
import { carriedDiscount, type DiscountTerms, discountAmount, findDiscount, periodIndex } from "./discounts.ts";
import { NummoError } from "./errors.ts";
import { newId } from "./ids.ts";
import {
  checkoutSessions,
  envSettings,
  grants,
  invoiceLines,
  invoices,
  ledgerEntries,
  plans,
  planVersions,
  settlementAttempts,
  subscriptions,
} from "./schema.ts";
import { type CustomerCtx, inCustomerTx, refresh } from "./snapshot.ts";
import {
  CHECKOUT_TTL_MS,
  createSubscribeCheckout,
  emit,
  endSubscription,
  isPaid,
  liveSubscriptions,
  type PlanVersionRow,
  replacedBy,
  subPayload,
  subscribeTerms,
} from "./subscriptions.ts";
import { inTrial, offeredTrial, trialCharge } from "./trials.ts";

type LiveRow = Awaited<ReturnType<typeof liveSubscriptions>>[number];

export type PlanChangeQuote = Proration & { periodStart: Date; periodEnd: Date; /** Taken off the new plan's base fee. */ discount: bigint };

/** When a paid subscription next stops if nobody pays more: its trial's end, or its period's. */
const paidUntil = (old: LiveRow, now: Date) => (inTrial(old.sub, now) ? old.sub.trialEndsAt! : periodAt(old.sub.periodAnchor, old.pv.periodHours!, now).end);

/**
 * What changing `old` to `pv` costs now. The direction comes from the list
 * prices (see `prorate` in the core). The credit is the unused part of what was
 * really paid for the current period: after a discount or a trial that is less
 * than the base fee. Throws `plan_change_blocked` when the change cannot be
 * priced safely: a failed payment, or the current period's base fee not
 * collected yet.
 */
export async function quotePlanChange(ctx: CustomerCtx, old: LiveRow, pv: PlanVersionRow, discount: DiscountTerms | null = null): Promise<PlanChangeQuote> {
  const s = old.sub;
  if (s.status === "past_due") {
    throw new NummoError("plan_change_blocked", "A payment on the current plan failed. Settle it before changing plans.");
  }
  const period = periodAt(s.periodAnchor, old.pv.periodHours!, ctx.now);
  const [inflight] = await ctx.tx
    .select({ id: settlementAttempts.id })
    .from(settlementAttempts)
    .where(and(eq(settlementAttempts.subscriptionId, s.id), eq(settlementAttempts.status, "pending")))
    .limit(1);
  if (inflight) throw new NummoError("plan_change_blocked", "A payment on the current plan is being confirmed. Try again in a minute.");

  const trial = inTrial(s, ctx.now);
  const [base] = await ctx.tx
    .select({ id: invoices.id, status: invoices.status })
    .from(invoices)
    .where(and(eq(invoices.subscriptionId, s.id), eq(invoices.periodStart, period.start), inArray(invoices.kind, ["activation", "renewal"])));
  if (!trial && base?.status !== "paid" && old.pv.baseAmount > 0n) {
    throw new NummoError("plan_change_blocked", "This period's payment on the current plan has not been collected yet. Try again in a few minutes.");
  }
  // The unused part of what this period cost. A proration line is not subtracted: that credit was paid for, on the plan before.
  let credit = 0n;
  if (base?.status === "paid") {
    const lines = await ctx.tx
      .select({ kind: invoiceLines.kind, amount: invoiceLines.amount })
      .from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, base.id), inArray(invoiceLines.kind, ["base", "discount", "trial"])));
    const paid = lines.reduce((sum, l) => sum + l.amount, 0n);
    // After a trial the payment covers the rest of the period, not all of it.
    const from = lines.some((l) => l.kind === "trial") && s.trialEndsAt ? s.trialEndsAt : period.start;
    const len = period.end.getTime() - from.getTime();
    const left = Math.min(Math.max(period.end.getTime() - ctx.now.getTime(), 0), len);
    if (paid > 0n && len > 0) credit = divCeil(paid * BigInt(left), BigInt(len));
  }
  const byPrice = prorate({
    from: { base: old.pv.baseAmount, periodHours: old.pv.periodHours! },
    to: { base: pv.baseAmount, periodHours: pv.periodHours! },
    periodStart: period.start,
    periodEnd: period.end,
    periodPaid: false,
    now: ctx.now,
  });
  const off = discountAmount(discount, pv.baseAmount, 0);
  const dueNow = pv.baseAmount - off - credit;
  const window = { periodStart: period.start, periodEnd: period.end };
  // A credit larger than the new fee would be lost, so that change waits for the period end too.
  if (byPrice.direction === "upgrade" && dueNow >= 0n) return { direction: "upgrade", credit, dueNow, discount: off, effectiveAt: ctx.now, ...window };
  return { direction: "downgrade", credit: 0n, dueNow: 0n, discount: 0n, effectiveAt: paidUntil(old, ctx.now), ...window };
}

/** The discount a plan change starts with: the code given, or what is left of the one on the current plan. */
async function changeDiscount(ctx: CustomerCtx, old: LiveRow, pv: PlanVersionRow, code: string | undefined, entered?: DiscountTerms | null): Promise<DiscountTerms | null> {
  if (code !== undefined) return findDiscount(ctx, code, pv);
  // A code entered on the checkout wins. A kept one is worked out again: its periods run on.
  if (entered && !entered.carried) return entered;
  const used = inTrial(old.sub, ctx.now) ? 0 : periodIndex(old.sub, old.pv.periodHours!, ctx.now) + 1;
  return carriedDiscount(ctx.tx, old.sub.id, pv, used);
}

const laterCode = (at: Date) =>
  new NummoError("discount_not_available", `This change takes effect on ${at.toISOString().slice(0, 10)}. Enter the code at the checkout you get then.`, {
    reason: "scheduled",
  });

/** The live main plan, or the add-on version, that attaching `pv` would replace, and whether it is paid. */
async function changeContext(ctx: CustomerCtx, pv: PlanVersionRow) {
  const [plan] = await ctx.tx
    .select()
    .from(plans)
    .where(and(eq(plans.orgId, ctx.scope.orgId), eq(plans.env, ctx.scope.env), eq(plans.id, pv.planId)));
  const live = await liveSubscriptions(ctx);
  const same = live.find((l) => l.pv.id === pv.id) ?? null;
  const replaced = replacedBy(live, pv, plan!.isAddon);
  return { plan: plan!, live, same, replaced, paidOld: replaced.find((r) => isPaid(r.pv)) ?? null };
}

export type AttachInput = {
  customerId: string;
  planId: string;
  version?: number;
  /** Where the checkout sends the customer after a successful payment. */
  successUrl?: string;
  /** Test environment only: activate a paid plan without a payment, for tests and demos. No trial, no discount. */
  skipPayment?: boolean;
  /** A code from `discounts` in the pricing config. */
  discountCode?: string;
};

export type AttachResult = {
  subscriptionId: string | null;
  status: "active" | "pending" | "scheduled" | "past_due" | "canceling";
  checkoutUrl: string | null;
  alreadyAttached: boolean;
  /** For an upgrade: the credit for the unused part of the current period, and what is due now. */
  proration?: { credit: string; dueNow: string };
  /** The discount the checkout applies: a code just given, or one kept from the current plan. */
  discount?: { code: string; amount: string; periods: number | "forever" };
  /** The checkout starts with a trial: nothing is charged at signing, and this much when it ends. */
  trial?: { hours: number; firstCharge: string };
  /** For a scheduled downgrade: when it takes effect. */
  effectiveAt?: string;
  replaced?: string[];
};

const publicBase = (publicUrl?: string) => (publicUrl ?? process.env.NUMMO_PUBLIC_URL ?? "http://localhost:8787").replace(/\/$/, "");

/**
 * POST /v1/attach (doc 04).
 *
 * - Free plan, nothing paid to replace: attached at once.
 * - Paid plan, nothing paid to replace: a pending subscription and a checkout.
 * - Paid to paid, upgrade: a checkout where the current wallet signs the new
 *   subscription, the prorated first charge and the old plan's cancellation.
 * - Paid to cheaper, or paid to free: scheduled for the end of the period.
 * - The current plan again: cancels a scheduled downgrade.
 */
export async function attach(db: Db, scope: Scope, input: AttachInput, opts: { publicUrl?: string } = {}): Promise<AttachResult> {
  const base = publicBase(opts.publicUrl);
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    const pv = await findPlanVersion(ctx.tx, scope, input.planId, input.version);
    const { replaced, same, paidOld } = await changeContext(ctx, pv);

    if (same) {
      // Attaching the current plan again keeps it: cancel a downgrade scheduled on it.
      if (same.sub.scheduledPlanVersionId) {
        await ctx.tx.update(subscriptions).set({ scheduledPlanVersionId: null, scheduledAt: null }).where(eq(subscriptions.id, same.sub.id));
        await emit(ctx.tx, scope, "subscription.change_scheduled", subPayload(same.sub, { planId: null, effectiveAt: null, canceled: true }));
      }
      return { subscriptionId: same.sub.id, status: same.sub.status as AttachResult["status"], checkoutUrl: null, alreadyAttached: true };
    }

    const paid = isPaid(pv);
    const skip = paid && input.skipPayment === true && scope.env === "test";
    if (paid && !skip && !pv.onchainPlanPda) {
      throw new NummoError(
        "plan_not_published",
        `plan ${pv.planId} v${pv.version} has no on-chain plan yet. Run \`nummo plans publish\` with the merchant wallet.`,
      );
    }

    // Leaving a paid plan.
    if (paidOld && !skip) {
      if (paidOld.sub.status === "canceling" && paidOld.sub.cancelAt && !paid) {
        // Already cancelled on-chain: it ends at its period end, then this plan starts.
        return schedule(ctx, paidOld, pv, paidOld.sub.cancelAt);
      }
      const open = paid ? await openCheckout(ctx, pv.id, "change") : null;
      if (open?.status === "submitted") return pendingResult(base, open, pv);
      const discount = paid ? await changeDiscount(ctx, paidOld, pv, input.discountCode, open?.discount as DiscountTerms | null) : null;
      const quote = paid ? await quotePlanChange(ctx, paidOld, pv, discount) : null;
      if (!quote || quote.direction === "downgrade") {
        const at = quote?.effectiveAt ?? paidUntil(paidOld, ctx.now);
        if (input.discountCode !== undefined) throw laterCode(at);
        return schedule(ctx, paidOld, pv, at);
      }
      if (!paidOld.sub.wallet) throw new NummoError("plan_change_blocked", "the current plan has no wallet on record");
      if (open) return pendingResult(base, await repriceCheckout(ctx, open, { amount: quote.dueNow, trialHours: null, discount, proration: quoteJson(quote) }), pv);
      const subscriptionId = newId("sub");
      await ctx.tx.insert(subscriptions).values({
        id: subscriptionId,
        ...scope,
        customerId: input.customerId,
        planVersionId: pv.id,
        status: "pending",
        periodAnchor: ctx.now,
      });
      const [session] = await ctx.tx
        .insert(checkoutSessions)
        .values({
          id: newId("cs"),
          ...scope,
          customerId: input.customerId,
          kind: "change",
          planVersionId: pv.id,
          subscriptionId,
          replacesSubscriptionId: paidOld.sub.id,
          // The wallet paying for the current plan must sign: it cancels that subscription.
          wallet: paidOld.sub.wallet,
          amount: quote.dueNow,
          discount,
          proration: quoteJson(quote),
          successUrl: input.successUrl ?? null,
          expiresAt: new Date(ctx.now.getTime() + CHECKOUT_TTL_MS),
        })
        .returning();
      return pendingResult(base, session!, pv);
    }

    if (paid && !skip) {
      const open = await openCheckout(ctx, pv.id, "subscribe");
      if (open?.status === "submitted") return pendingResult(base, open, pv);
      // A code typed on an open checkout stays there unless this call brings another.
      const discount = input.discountCode !== undefined ? await findDiscount(ctx, input.discountCode, pv) : ((open?.discount ?? null) as DiscountTerms | null);
      const trialHours = await offeredTrial(ctx, pv);
      if (open) return pendingResult(base, await repriceCheckout(ctx, open, subscribeTerms(pv, trialHours, discount)), pv);
      const { sessionId } = await createSubscribeCheckout(ctx, pv, { successUrl: input.successUrl, trialHours, discount });
      const [session] = await ctx.tx.select().from(checkoutSessions).where(eq(checkoutSessions.id, sessionId));
      return pendingResult(base, session!, pv);
    }
    if (input.discountCode !== undefined && !skip) await findDiscount(ctx, input.discountCode, pv); // refuses: a free plan has no price to discount

    const id = newId("sub");
    await ctx.tx.insert(subscriptions).values({ id, ...scope, customerId: input.customerId, planVersionId: pv.id, status: "active", periodAnchor: ctx.now });
    for (const r of replaced) await endSubscription(ctx, r.sub.id, "replaced");
    await refresh(ctx);
    return { subscriptionId: id, status: "active", checkoutUrl: null, alreadyAttached: false, replaced: replaced.map((r) => r.sub.id) };
  });
}

const quoteJson = (q: PlanChangeQuote) => ({
  credit: q.credit.toString(),
  dueNow: q.dueNow.toString(),
  periodStart: q.periodStart.toISOString(),
  periodEnd: q.periodEnd.toISOString(),
});

type SessionRow = typeof checkoutSessions.$inferSelect;
export type CheckoutTerms = { amount: bigint; trialHours: number | null; discount: DiscountTerms | null; proration?: unknown };

/**
 * New terms for a checkout nobody has signed yet. A transaction already built
 * for the old terms is forgotten, so a copy signed late is refused.
 */
export async function repriceCheckout(ctx: CustomerCtx, s: SessionRow, terms: CheckoutTerms): Promise<SessionRow> {
  if (sameDiscount(s.discount as DiscountTerms | null, terms.discount) && s.trialHours === terms.trialHours) {
    // A plan change is priced again when the wallet asks for its transaction, so a credit that shrank meanwhile is not new terms.
    if (s.kind === "change") return { ...s, ...terms };
    if (s.amount === terms.amount) return s;
  }
  const [u] = await ctx.tx
    .update(checkoutSessions)
    .set({ ...terms, message: null, lastValidBlockHeight: null })
    .where(and(eq(checkoutSessions.id, s.id), eq(checkoutSessions.status, "open")))
    .returning();
  if (!u) throw new NummoError("checkout_closed", "this checkout was already submitted");
  return u;
}

const sameDiscount = (a: DiscountTerms | null, b: DiscountTerms | null) =>
  a?.code === b?.code && a?.percentOff === b?.percentOff && a?.amountOff === b?.amountOff && a?.periods === b?.periods;

/** The discount and trial of a checkout or preview, as the API shows them. */
function termsJson(pv: PlanVersionRow, trialHours: number | null, discount: DiscountTerms | null) {
  return {
    ...(discount ? { discount: { code: discount.code, amount: formatBaseUnits(discountAmount(discount, pv.baseAmount, 0)), periods: discount.periods } } : {}),
    ...(trialHours !== null ? { trial: { hours: trialHours, firstCharge: formatBaseUnits(trialCharge(pv, trialHours, discount).due) } } : {}),
  };
}

function pendingResult(base: string, s: SessionRow, pv: PlanVersionRow): AttachResult {
  const quote = s.kind === "change" ? (s.proration as { credit: string } | null) : null;
  return {
    subscriptionId: s.subscriptionId,
    status: "pending",
    checkoutUrl: `${base}/checkout/${s.id}`,
    alreadyAttached: false,
    ...(quote ? { proration: { credit: formatBaseUnits(BigInt(quote.credit)), dueNow: formatBaseUnits(s.amount) } } : {}),
    ...termsJson(pv, s.trialHours, s.discount as DiscountTerms | null),
  };
}

/** The code box on the checkout page: apply a code to an open checkout, or remove the one on it with null. */
export async function setCheckoutDiscount(db: Db, sessionId: string, code: string | null) {
  const [row] = await db
    .select({ s: checkoutSessions, pv: planVersions })
    .from(checkoutSessions)
    .leftJoin(planVersions, eq(planVersions.id, checkoutSessions.planVersionId))
    .where(eq(checkoutSessions.id, sessionId));
  if (!row) throw new NummoError("checkout_not_found", "checkout not found");
  const { pv } = row;
  if (!pv) throw new NummoError("discount_not_available", "A code cannot be used on this purchase.", { reason: "plan" });
  await inCustomerTx(
    db,
    { orgId: row.s.orgId, env: row.s.env },
    row.s.customerId,
    async (ctx) => {
      const [s] = await ctx.tx.select().from(checkoutSessions).where(eq(checkoutSessions.id, sessionId));
      if (s!.status !== "open" || s!.expiresAt <= ctx.now) throw new NummoError("checkout_closed", `this checkout is ${s!.status === "open" ? "expired" : s!.status}`);
      const kept = (s!.discount as DiscountTerms | null)?.carried ? (s!.discount as DiscountTerms) : null;
      const discount = code === null ? kept : await findDiscount(ctx, code, pv, s!.subscriptionId);
      await repriceCheckout(ctx, s!, await checkoutTerms(ctx, s!, pv, { trialHours: s!.trialHours, discount }));
    },
    { create: false },
  );
}

/** Price an open checkout with these terms now. */
export async function checkoutTerms(ctx: CustomerCtx, s: SessionRow, pv: PlanVersionRow, t: Pick<CheckoutTerms, "trialHours" | "discount">): Promise<CheckoutTerms> {
  if (s.kind !== "change") return subscribeTerms(pv, t.trialHours, t.discount);
  const old = (await liveSubscriptions(ctx)).find((l) => l.sub.id === s.replacesSubscriptionId);
  if (!old) throw new NummoError("checkout_closed", "the plan this checkout replaces is no longer active");
  const discount = await changeDiscount(ctx, old, pv, undefined, t.discount);
  const q = await quotePlanChange(ctx, old, pv, discount);
  if (q.direction !== "upgrade") {
    if (discount && !discount.carried) throw laterCode(q.effectiveAt);
    throw new NummoError("checkout_closed", "this change now takes effect at the period end; start it again");
  }
  return { amount: q.dueNow, trialHours: null, discount, proration: quoteJson(q) };
}

/** Reuse an open checkout for the same plan version, so retries do not pile up pending subscriptions. */
async function openCheckout(ctx: CustomerCtx, planVersionId: string, kind: "subscribe" | "change") {
  const [open] = await ctx.tx
    .select()
    .from(checkoutSessions)
    .where(
      and(
        eq(checkoutSessions.orgId, ctx.scope.orgId),
        eq(checkoutSessions.env, ctx.scope.env),
        eq(checkoutSessions.customerId, ctx.customerId),
        eq(checkoutSessions.planVersionId, planVersionId),
        eq(checkoutSessions.kind, kind),
        inArray(checkoutSessions.status, ["open", "submitted"]),
        gt(checkoutSessions.expiresAt, ctx.now),
      ),
    )
    .limit(1);
  return open ?? null;
}

async function schedule(ctx: CustomerCtx, old: LiveRow, pv: PlanVersionRow, at: Date): Promise<AttachResult> {
  const [u] = await ctx.tx
    .update(subscriptions)
    .set({ scheduledPlanVersionId: pv.id, scheduledAt: at })
    .where(eq(subscriptions.id, old.sub.id))
    .returning();
  await emit(ctx.tx, ctx.scope, "subscription.change_scheduled", subPayload(u!, { planId: pv.planId, version: pv.version, effectiveAt: at.toISOString() }));
  return { subscriptionId: old.sub.id, status: "scheduled", checkoutUrl: null, alreadyAttached: false, effectiveAt: at.toISOString() };
}

/** POST /v1/preview: what attaching a plan would do and cost, without changing anything. */
export async function preview(db: Db, scope: Scope, input: { customerId: string; planId: string; version?: number; discountCode?: string }) {
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    const pv = await findPlanVersion(ctx.tx, scope, input.planId, input.version);
    const { same, paidOld, replaced } = await changeContext(ctx, pv);
    const target = {
      planId: pv.planId,
      version: pv.version,
      name: pv.name,
      price: pv.periodHours ? { amount: formatBaseUnits(pv.baseAmount), periodHours: pv.periodHours, period: describePeriod(pv.periodHours) } : null,
      ceiling: pv.ceilingAmount !== null ? formatBaseUnits(pv.ceilingAmount) : null,
    };
    const from = replaced[0] ? { planId: replaced[0].pv.planId, version: replaced[0].pv.version, subscriptionId: replaced[0].sub.id } : null;
    if (same) return { change: "none" as const, plan: target, from: null, dueNow: "0", credit: "0", effectiveAt: ctx.now.toISOString(), signatureRequired: false };
    if (paidOld && isPaid(pv)) {
      const discount = await changeDiscount(ctx, paidOld, pv, input.discountCode);
      let q: PlanChangeQuote;
      try {
        q = await quotePlanChange(ctx, paidOld, pv, discount);
      } catch (e) {
        if (e instanceof NummoError) return { change: "blocked" as const, plan: target, from, reason: e.message, dueNow: "0", credit: "0", effectiveAt: null, signatureRequired: false };
        throw e;
      }
      if (q.direction === "downgrade" && input.discountCode !== undefined) throw laterCode(q.effectiveAt);
      return {
        ...termsJson(pv, null, q.direction === "upgrade" ? discount : null),
        change: q.direction,
        plan: target,
        from,
        dueNow: formatBaseUnits(q.dueNow),
        credit: formatBaseUnits(q.credit),
        effectiveAt: q.effectiveAt.toISOString(),
        // A downgrade to a paid plan is signed at the period end.
        signatureRequired: true,
      };
    }
    if (paidOld) {
      if (input.discountCode !== undefined) await findDiscount(ctx, input.discountCode, pv);
      const at = paidOld.sub.cancelAt ?? paidUntil(paidOld, ctx.now);
      return { change: "downgrade" as const, plan: target, from, dueNow: "0", credit: "0", effectiveAt: at.toISOString(), signatureRequired: false };
    }
    const discount = input.discountCode === undefined ? null : await findDiscount(ctx, input.discountCode, pv);
    const terms = subscribeTerms(pv, isPaid(pv) ? await offeredTrial(ctx, pv) : null, discount);
    return {
      ...termsJson(pv, terms.trialHours, discount),
      change: "new" as const,
      plan: target,
      from,
      dueNow: formatBaseUnits(terms.amount),
      credit: "0",
      effectiveAt: ctx.now.toISOString(),
      signatureRequired: isPaid(pv),
    };
  });
}

// ------------------------------------------------------------------ one-off top-ups

export async function loadEnvSettings(db: Db, scope: Scope) {
  const [row] = await db.select().from(envSettings).where(and(eq(envSettings.orgId, scope.orgId), eq(envSettings.env, scope.env)));
  return {
    payTo: row?.payTo ?? null,
    topUps: (row?.topUps ?? []) as TopUpDoc[],
    payPerUse: (row?.payPerUse ?? []) as PayPerUseDoc[],
    models: (row?.models ?? []) as ModelDoc[],
    discounts: (row?.discounts ?? []) as DiscountDoc[],
  };
}

/** The wallet one-off payments go to: `payTo` from the config, else the owner of the latest published plan. */
export async function topUpDestination(db: Db, scope: Scope): Promise<string | null> {
  const { payTo } = await loadEnvSettings(db, scope);
  if (payTo) return payTo;
  const [pv] = await db
    .select({ owner: planVersions.onchainOwner })
    .from(planVersions)
    .where(and(eq(planVersions.orgId, scope.orgId), eq(planVersions.env, scope.env), isNotNull(planVersions.onchainOwner)))
    .orderBy(desc(planVersions.publishedAt))
    .limit(1);
  return pv?.owner ?? null;
}

export type TopUpInput = { customerId: string; featureId: string; amount: bigint; successUrl?: string };

/** POST /v1/topups: a checkout where the customer buys `amount` worth of a feature's balance with one transfer. */
export async function createTopUp(db: Db, scope: Scope, input: TopUpInput, opts: { publicUrl?: string; reference: () => string }) {
  const { topUps } = await loadEnvSettings(db, scope);
  const price = topUps.find((t) => t.feature === input.featureId);
  if (!price) throw new NummoError("topup_not_available", `${input.featureId} cannot be topped up; add it to topUps in the pricing config`);
  const min = BigInt(price.min);
  const max = BigInt(price.max);
  if (input.amount < min || input.amount > max) {
    throw new NummoError("invalid_request", `a top-up of ${input.featureId} is between ${formatBaseUnits(min)} and ${formatBaseUnits(max)} USDC`);
  }
  const payTo = await topUpDestination(db, scope);
  if (!payTo) throw new NummoError("topup_not_available", "no merchant wallet to pay: set payTo in the pricing config, or publish a plan");
  const quantity = topUpQuantity(input.amount, { price: BigInt(price.price), per: qty(price.per) });
  const base = publicBase(opts.publicUrl);
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    const id = newId("cs");
    await ctx.tx.insert(checkoutSessions).values({
      id,
      ...scope,
      customerId: input.customerId,
      kind: "topup",
      featureId: input.featureId,
      quantity: formatQty(quantity),
      payTo,
      reference: opts.reference(),
      amount: input.amount,
      successUrl: input.successUrl ?? null,
      expiresAt: new Date(ctx.now.getTime() + CHECKOUT_TTL_MS),
    });
    return {
      checkoutUrl: `${base}/checkout/${id}`,
      featureId: input.featureId,
      quantity: formatQty(quantity),
      amount: formatBaseUnits(input.amount),
    };
  });
}

/** The grant a top-up invoice paid for, if it was made. */
async function topUpGrants(ctx: CustomerCtx, invoiceId: string) {
  return ctx.tx
    .select()
    .from(grants)
    .where(
      and(
        eq(grants.orgId, ctx.scope.orgId),
        eq(grants.env, ctx.scope.env),
        eq(grants.customerId, ctx.customerId),
        eq(grants.source, "topup"),
        eq(grants.invoiceId, invoiceId),
      ),
    );
}

/** Correct a grant's balance with an entry of its own, so rule 2 (remaining = amount + entries) still holds. */
async function adjustGrant(ctx: CustomerCtx, grantId: string, featureId: string, delta: bigint) {
  await ctx.tx
    .update(grants)
    .set({ remaining: sql`${grants.remaining} + ${formatQty(delta)}::numeric` })
    .where(eq(grants.id, grantId));
  await ctx.tx.insert(ledgerEntries).values({ ...ctx.scope, customerId: ctx.customerId, featureId, grantId, delta: formatQty(delta), reason: "adjustment" });
}

/**
 * Grant a purchased balance. It never expires and is used after plan grants (rule 3).
 * An invoice grants once: if its payment was reversed and then collected again,
 * the customer gets back what the reversal took, not a second full grant.
 */
export async function grantTopUp(ctx: CustomerCtx, featureId: string, quantity: string, invoiceId?: string) {
  const prior = invoiceId ? (await topUpGrants(ctx, invoiceId)).find((g) => g.featureId === featureId) : undefined;
  if (prior) {
    const [r] = await ctx.tx
      .select({ v: sql<string>`coalesce(sum(${ledgerEntries.delta}), 0)::text` })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.grantId, prior.id), eq(ledgerEntries.reason, "adjustment")));
    const taken = -qty(r!.v);
    if (taken > 0n) await adjustGrant(ctx, prior.id, featureId, taken);
    return prior.id;
  }
  const id = newId("grt");
  await ctx.tx.insert(grants).values({
    id,
    ...ctx.scope,
    customerId: ctx.customerId,
    featureId,
    source: "topup",
    amount: quantity,
    remaining: quantity,
    resetHours: null,
    expiresAt: null,
    invoiceId: invoiceId ?? null,
    createdAt: ctx.now,
  });
  return id;
}

/**
 * The payment behind a top-up turned out not to exist: take back what is left of
 * its balance. What the customer already used stays used; no balance goes negative.
 */
export async function reverseTopUp(ctx: CustomerCtx, invoiceId: string) {
  for (const g of await topUpGrants(ctx, invoiceId)) {
    const left = qty(g.remaining);
    if (left > 0n) await adjustGrant(ctx, g.id, g.featureId, -left);
  }
}

// ------------------------------------------------------------------ automatic top-ups

/**
 * After usage, refill any balance with an automatic top-up that fell below its
 * threshold: write an open `topup` invoice on the subscription, which the
 * settlement worker pulls like any other. The credits are granted once the
 * pull confirms. At most one open refill per subscription and feature, and at
 * most `maxPerPeriod` per billing period, which the on-chain ceiling includes.
 */
export async function maybeAutoTopUp(ctx: CustomerCtx) {
  for (const a of ctx.autoTopUps) {
    if (a.status !== "active" && a.status !== "canceling") continue;
    const [bal] = await ctx.tx
      .select({ v: sql<string>`coalesce(sum(${grants.remaining}), 0)::text` })
      .from(grants)
      .where(
        and(
          eq(grants.orgId, ctx.scope.orgId),
          eq(grants.env, ctx.scope.env),
          eq(grants.customerId, ctx.customerId),
          eq(grants.featureId, a.featureId),
          sql`(${grants.expiresAt} is null or ${grants.expiresAt} > ${ctx.now})`,
        ),
      );
    if (qty(bal!.v) >= a.below) continue;
    const refills = await ctx.tx
      .select({ status: invoices.status })
      .from(invoices)
      .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
      .where(
        and(
          eq(invoices.subscriptionId, a.subscriptionId),
          eq(invoices.kind, "topup"),
          eq(invoiceLines.featureId, a.featureId),
          inArray(invoices.status, ["open", "paid"]),
          sql`(${invoices.status} = 'open' or ${invoices.periodStart} = ${a.periodStart})`,
        ),
      );
    if (refills.some((r) => r.status === "open")) continue;
    if (refills.length >= a.maxPerPeriod) continue;
    const invoiceId = newId("inv");
    await ctx.tx.insert(invoices).values({
      id: invoiceId,
      ...ctx.scope,
      customerId: ctx.customerId,
      subscriptionId: a.subscriptionId,
      kind: "topup",
      periodStart: a.periodStart,
      total: a.price,
    });
    await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId, kind: "topup", featureId: a.featureId, quantity: formatQty(a.quantity), amount: a.price });
    await emit(ctx.tx, ctx.scope, "invoice.finalized", {
      invoiceId,
      subscriptionId: a.subscriptionId,
      customerId: ctx.customerId,
      kind: "topup",
      periodStart: a.periodStart.toISOString(),
      total: formatBaseUnits(a.price),
      automatic: true,
    });
  }
}
