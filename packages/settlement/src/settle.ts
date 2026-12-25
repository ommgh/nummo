/**
 * The settlement worker (doc 03, "Collecting each period" and "When a pull fails").
 *
 * For each live paid subscription, one pass:
 *
 *   1. Resolve any transaction still in flight. While one is unresolved, do
 *      nothing else for this subscription: a second transaction for the same
 *      invoice could land too and charge the customer twice. Transactions of
 *      subscriptions that ended meanwhile are resolved too, so money that
 *      arrived late is still recorded.
 *   2. Read the on-chain record and apply what the customer did there
 *      (cancel, resume, revoke) before pulling anything.
 *   3. Write invoices: the base fee at each period boundary, and accrued
 *      overage once it reaches the threshold or the period is about to end.
 *   4. Pull the oldest open invoice, cut to what the on-chain ceiling has
 *      left, unless a failed payment is waiting for its next retry.
 *
 * A pass over many customers takes time, so nothing here works from a time
 * read when the pass began: every decision reads the clock when it is made.
 * Customers are settled side by side, a few at once; one customer's
 * subscriptions stay in sequence.
 *
 * Network calls never happen inside a database transaction. Every state change
 * happens under the customer's row lock (`inCustomerTx`), the same lock `track`
 * takes, so usage and billing never interleave.
 */

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { formatBaseUnits, HOUR_MS, periodAt } from "@usenummo/core";
import {
  cancellationEnd,
  clock,
  type CustomerCtx,
  type Db,
  describeDiscount,
  discountAmount,
  discountOf,
  emit,
  endSubscription,
  type Env,
  firstCharge,
  grantTopUp,
  inCustomerTx,
  inFinalCollection,
  inTrial,
  isAutopay,
  LIVE_STATUSES,
  newId,
  periodIndex,
  reverseTopUp,
  schema,
  type Scope,
  subPayload,
  trialCharge,
  trialHoursOf,
} from "@usenummo/db";
import type { Chain, ChainError, OnchainAuthority, OnchainPlan, OnchainSubscription } from "@usenummo/solana";
import type { Chains } from "./chains.ts";
import { DEFAULT_CONCURRENCY, eachLimit, groupBy } from "./concurrency.ts";
import { describeFailure, type Outcome, outcomeOf, waitForOutcome } from "./confirm.ts";
import type { SettlementSettings } from "./settings.ts";

const { accruals, checkoutSessions, invoiceLines, invoices, payments, planVersions, settlementAttempts, subscriptions } = schema;

type SubRow = typeof subscriptions.$inferSelect;
type PvRow = typeof planVersions.$inferSelect;
type InvoiceRow = typeof invoices.$inferSelect;

type AttemptRow = typeof settlementAttempts.$inferSelect;

/** Something the operator should look at, by subscription. */
export type Stuck = { env: Env; subscriptionId: string; reason: string };

export type TickReport = {
  subscriptions: number;
  /** Subscriptions this pass had to ask the chain about. The rest had nothing due. */
  attempted: number;
  pulls: number;
  errors: { subscriptionId: string; error: string }[];
  /** Money that is due and cannot be collected for a reason that is not the customer's. */
  stuck: Stuck[];
  /** Payments taken back this pass because their transaction turned out not to exist. */
  reverted: { env: Env; paymentId: string; signature: string }[];
  /** Payments the cluster has long had no record of, and that we could not judge either way. */
  unconfirmed: { env: Env; paymentId: string; signature: string }[];
};

export const emptyTickReport = (): TickReport => ({ subscriptions: 0, attempted: 0, pulls: 0, errors: [], stuck: [], reverted: [], unconfirmed: [] });

const scopeOf = (s: { orgId: string; env: Env }): Scope => ({ orgId: s.orgId, env: s.env });

function withCustomer<T>(db: Db, sub: SubRow, fn: (ctx: CustomerCtx) => Promise<T>) {
  return inCustomerTx(db, scopeOf(sub), sub.customerId, fn, { create: false });
}

async function reloadSub(ctx: CustomerCtx, id: string) {
  const [row] = await ctx.tx.select().from(subscriptions).where(eq(subscriptions.id, id));
  return row!;
}

/** Live paid subscriptions with a wallet, in one environment. */
export async function settleableSubscriptions(db: Db, env: Env) {
  return db
    .select({ sub: subscriptions, pv: planVersions })
    .from(subscriptions)
    .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
    .where(
      and(
        eq(subscriptions.env, env),
        inArray(subscriptions.status, ["active", "past_due", "canceling"]),
        isNotNull(planVersions.ceilingAmount),
        isNotNull(subscriptions.wallet),
        isNotNull(subscriptions.subscriptionPda),
      ),
    );
}

/** One worker pass over every environment that has a chain. A failure in one does not stop the other. */
export async function settleAll(db: Db, chains: Chains, settings: SettlementSettings): Promise<TickReport> {
  const report = emptyTickReport();
  for (const env of ["test", "live"] as const) {
    const chain = chains[env];
    if (!chain) continue;
    try {
      const r = await settleEnv(db, chain, env, settings);
      report.subscriptions += r.subscriptions;
      report.attempted += r.attempted;
      report.pulls += r.pulls;
      report.errors.push(...r.errors);
      report.stuck.push(...r.stuck);
      report.reverted.push(...r.reverted);
      report.unconfirmed.push(...r.unconfirmed);
    } catch (e) {
      report.errors.push({ subscriptionId: `(${env})`, error: (e as Error).message });
    }
  }
  return report;
}

/** One worker pass over one environment. */
export async function settleEnv(db: Db, chain: Chain, env: Env, settings: SettlementSettings): Promise<TickReport> {
  const report = emptyTickReport();
  const limit = settings.concurrency ?? DEFAULT_CONCURRENCY;
  const fail = (subscriptionId: string, e: unknown) => report.errors.push({ subscriptionId, error: (e as Error).message });

  await eachLimit(await orphanedAttempts(db, env), limit, async (att) => {
    try {
      await applyPullOutcome(db, chain, settings, att.id, await outcomeOf(chain, att.signature, att.lastValidBlockHeight));
    } catch (e) {
      fail(att.subscriptionId ?? "(unknown)", e);
    }
  });

  const plans: PlanCache = new Map();
  const held = (subscriptionId: string, reason: string) => report.stuck.push({ env, subscriptionId, reason });
  const customers = groupBy(await settleableSubscriptions(db, env), ({ sub }) => `${sub.orgId}/${sub.customerId}`);
  await eachLimit(customers, limit, async (rows) => {
    for (const { sub, pv } of rows) {
      report.subscriptions++;
      try {
        const r = await settleSubscription(db, chain, settings, sub, pv, { plans, held });
        if (r !== "idle") report.attempted++;
        if (r === "pulled") report.pulls++;
      } catch (e) {
        report.attempted++;
        fail(sub.id, e);
      }
    }
  });

  try {
    const f = await finalizePayments(db, chain, env);
    report.reverted = f.reverted;
    report.unconfirmed = f.unconfirmed;
  } catch (e) {
    fail("(finality check)", e);
  }
  report.stuck.push(...(await stuckPulls(db, env)));
  return report;
}

/** Pulls still in flight for subscriptions that are no longer settled. Those of live ones are resolved with the subscription. */
async function orphanedAttempts(db: Db, env: Env): Promise<AttemptRow[]> {
  const rows = await db
    .select({ att: settlementAttempts })
    .from(settlementAttempts)
    .innerJoin(subscriptions, eq(subscriptions.id, settlementAttempts.subscriptionId))
    .where(
      and(
        eq(settlementAttempts.env, env),
        eq(settlementAttempts.status, "pending"),
        isNotNull(settlementAttempts.invoiceId),
        notInArray(subscriptions.status, [...LIVE_STATUSES]),
      ),
    );
  return rows.map((r) => r.att);
}

/** Whether a failure is worth an alert: an unrecognised error at once, a network one when it keeps happening. */
const TRANSIENT_ALERT_AFTER = 3;

/** Live subscriptions whose last pulls failed for a reason of ours. */
async function stuckPulls(db: Db, env: Env): Promise<Stuck[]> {
  const rows = await db
    .select({ id: subscriptions.id, failures: subscriptions.pullFailures })
    .from(subscriptions)
    .where(and(eq(subscriptions.env, env), inArray(subscriptions.status, [...LIVE_STATUSES]), gt(subscriptions.pullFailures, 0)));
  const out: Stuck[] = [];
  for (const r of rows) {
    const [last] = await db
      .select({ kind: settlementAttempts.errorKind, error: settlementAttempts.error })
      .from(settlementAttempts)
      .where(and(eq(settlementAttempts.subscriptionId, r.id), eq(settlementAttempts.status, "failed")))
      .orderBy(desc(settlementAttempts.createdAt))
      .limit(1);
    if (isNetworkKind(last?.kind) && r.failures < TRANSIENT_ALERT_AFTER) continue;
    out.push({ env, subscriptionId: r.id, reason: `${r.failures} failed pull(s), last: ${last?.kind ?? "unknown"} ${last?.error ?? ""}`.trim() });
  }
  return out;
}

type PlanCache = Map<string, Promise<OnchainPlan | null>>;
type PassContext = { plans: PlanCache; held: (subscriptionId: string, reason: string) => void };

/** Each plan is read once per pass. */
function planFor(cache: PlanCache, chain: Chain, address: string) {
  let p = cache.get(address);
  if (!p) cache.set(address, (p = chain.getPlan(address)));
  return p;
}

/**
 * Settle one subscription. `idle` means nothing was due and the chain was not
 * asked, `checked` that it was but no pull was sent.
 */
export async function settleSubscription(
  db: Db,
  chain: Chain,
  settings: SettlementSettings,
  sub: SubRow,
  pv: PvRow,
  pass: PassContext = { plans: new Map(), held: () => {} },
): Promise<"idle" | "checked" | "pulled"> {
  // 1. Anything in flight?
  const pending = await db
    .select()
    .from(settlementAttempts)
    .where(and(eq(settlementAttempts.subscriptionId, sub.id), eq(settlementAttempts.status, "pending"), isNotNull(settlementAttempts.invoiceId)));
  for (const att of pending) {
    const o = await outcomeOf(chain, att.signature, att.lastValidBlockHeight);
    if (o.state === "pending") return "checked";
    await applyPullOutcome(db, chain, settings, att.id, o);
  }

  const [current] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  if (!current || current.status === "ended") return "idle";

  // 2. Endings already known from the chain, a scheduled downgrade, or the retry schedule.
  const now = clock.now();
  if (current.cancelAt && now >= current.cancelAt) {
    await withCustomer(db, current, (ctx) => endSubscription(ctx, current.id, current.replacedBy ? "replaced" : "canceled"));
    return "idle";
  }
  if (current.scheduledAt && now >= current.scheduledAt) {
    // Not renewed: the scheduled plan takes over (endSubscription starts it).
    await withCustomer(db, current, (ctx) => endSubscription(ctx, current.id, "downgraded"));
    return "idle";
  }
  if (current.status === "past_due" && current.nextRetryAt === null && current.pastDueSince) {
    // No retry left (a frozen account): end when the grace period does.
    const graceEnd = current.pastDueSince.getTime() + settings.retrySchedule.at(-1)!;
    if (now.getTime() >= graceEnd) {
      await withCustomer(db, current, (ctx) => endSubscription(ctx, current.id, "payment_failed"));
      return "idle";
    }
  }

  if (current.trialEndsAt && !current.trialConvertedAt && !inTrial(current, now)) {
    // The trial is over and nothing was charged. Ask the chain first: if the customer cancelled in time, there is no first charge to write.
    const onchain = await chain.getSubscription(current.subscriptionPda!);
    const after = await applyOnchainState(db, current, onchain, onchain ? await chain.getAuthority(current.wallet!) : null);
    if (!after || after.status === "ended") return "checked";
  }

  // 3. Invoices.
  await writeInvoices(db, settings, current, pv);

  // 4. Collect the oldest open invoice.
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.subscriptionId, sub.id), eq(invoices.status, "open")))
    .orderBy(asc(invoices.createdAt), asc(invoices.id))
    .limit(1);
  if (!invoice) return "idle";
  if (current.status === "past_due" && (current.nextRetryAt === null || current.nextRetryAt > now)) return "idle";
  if (current.pullRetryAt && current.pullRetryAt > now) return "idle";

  // Read the subscriber record and the plan before every pull (doc 03, "Reconciliation").
  const onchain = await chain.getSubscription(current.subscriptionPda!);
  const authority = onchain ? await chain.getAuthority(current.wallet!) : null;
  const fresh = await applyOnchainState(db, current, onchain, authority);
  if (!fresh || fresh.status === "ended" || !onchain) return "checked";
  // Gone or not readable: the reconciler decides which, over several reads. Either way, do not pull.
  if (goneReason(onchain, authority) || isStaleRead(fresh, onchain)) return "checked";
  if (fresh.cancelAt && clock.now() >= fresh.cancelAt) return "checked";

  const plan = await planFor(pass.plans, chain, pv.onchainPlanPda!);
  if (!plan) {
    pass.held(sub.id, `the on-chain plan ${pv.onchainPlanPda} cannot be read`);
    return "checked";
  }
  return (await collect(db, chain, settings, fresh, plan, onchain, invoice, pass)) ? "pulled" : "checked";
}

// ------------------------------------------------------------------ on-chain state

/**
 * An RPC node that lags or is misconfigured answers "no such account" for one
 * that exists. So a missing record ends a subscription only when at least this
 * many reconciler reads, over at least this long, all agreed.
 */
export const MISSING_READS = 3;
export const MISSING_FOR_MS = 5 * 60_000;

/** Why pulls can never succeed again, if these reads are right. */
export function goneReason(onchain: OnchainSubscription | null, authority: OnchainAuthority | null): "revoked" | "authority_closed" | null {
  if (!onchain) return "revoked";
  // A closed or re-created authority leaves the record abandoned.
  return !authority || authority.initId !== onchain.initId ? "authority_closed" : null;
}

/** A record from before this subscription began: the wallet's previous one, which lived at the same address. */
const isStaleRead = (sub: SubRow, onchain: OnchainSubscription) => onchain.currentPeriodStart < sub.periodAnchor;

/**
 * Reconcile one subscription with its on-chain record (doc 03, "Reconciliation").
 * Returns the updated row, or null if it ended. Only the reconciler sets
 * `countMissing`; other callers leave a missing record for it to judge.
 */
export async function applyOnchainState(
  db: Db,
  sub: SubRow,
  onchain: OnchainSubscription | null,
  authority: OnchainAuthority | null,
  opts: { countMissing?: boolean } = {},
) {
  return withCustomer(db, sub, async (ctx) => {
    const s = await reloadSub(ctx, sub.id);
    if (s.status === "ended" || s.status === "pending") return s;
    if (onchain && isStaleRead(s, onchain)) return s;

    const gone = goneReason(onchain, authority);
    if (gone || !onchain) {
      if (!opts.countMissing) return s;
      const since = s.onchainMissingSince ?? ctx.now;
      const reads = s.onchainMissingReads + 1;
      if (reads >= MISSING_READS && ctx.now.getTime() - since.getTime() >= MISSING_FOR_MS) {
        await endSubscription(ctx, s.id, gone!);
        return null;
      }
      const [u] = await ctx.tx
        .update(subscriptions)
        .set({ onchainMissingSince: since, onchainMissingReads: reads })
        .where(eq(subscriptions.id, s.id))
        .returning();
      return u!;
    }
    if (s.onchainMissingReads > 0) {
      await ctx.tx.update(subscriptions).set({ onchainMissingSince: null, onchainMissingReads: 0 }).where(eq(subscriptions.id, s.id));
    }
    if (onchain.expiresAt) {
      // Cancelled before a trial's first charge: it ends with the trial, not with the on-chain period.
      const end = cancellationEnd(s, onchain.expiresAt);
      if (ctx.now >= end) {
        if (s.cancelAt?.getTime() !== end.getTime()) {
          await ctx.tx.update(subscriptions).set({ cancelAt: end }).where(eq(subscriptions.id, s.id));
        }
        await endSubscription(ctx, s.id, "canceled");
        return null;
      }
      if (s.cancelAt?.getTime() !== end.getTime()) {
        const [u] = await ctx.tx
          .update(subscriptions)
          .set({ cancelAt: end, status: s.status === "active" ? "canceling" : s.status })
          .where(eq(subscriptions.id, s.id))
          .returning();
        await emit(ctx.tx, ctx.scope, "subscription.canceled", subPayload(u!, { endsAt: end.toISOString() }));
        return u!;
      }
    } else if (s.cancelAt !== null) {
      const [u] = await ctx.tx
        .update(subscriptions)
        .set({ cancelAt: null, status: s.status === "canceling" ? "active" : s.status })
        .where(eq(subscriptions.id, s.id))
        .returning();
      await emit(ctx.tx, ctx.scope, "subscription.resumed", subPayload(u!));
      return u!;
    }
    return s;
  });
}

// ------------------------------------------------------------------ invoices

async function addLinesFromAccruals(ctx: CustomerCtx, subscriptionId: string, invoiceId: string) {
  const rows = await ctx.tx
    .select()
    .from(accruals)
    .where(and(eq(accruals.subscriptionId, subscriptionId), sql`${accruals.amount} > ${accruals.invoiced}`));
  let total = 0n;
  for (const a of rows) {
    const amount = a.amount - a.invoiced;
    await ctx.tx.insert(invoiceLines).values({
      id: newId("il"),
      invoiceId,
      kind: "overage",
      featureId: a.featureId,
      quantity: sql`${a.billableUnits}::numeric - ${a.invoicedUnits}::numeric`,
      amount,
      accrualId: a.id,
    });
    await ctx.tx
      .update(accruals)
      .set({ invoiced: a.amount, invoicedUnits: a.billableUnits, updatedAt: ctx.now })
      .where(eq(accruals.id, a.id));
    total += amount;
  }
  return total;
}

/** Overage not yet on an invoice, in base units. */
async function uninvoiced(ctx: CustomerCtx, subscriptionId: string): Promise<bigint> {
  const [r] = await ctx.tx
    .select({ v: sql<string>`coalesce(sum(${accruals.amount} - ${accruals.invoiced}), 0)::text` })
    .from(accruals)
    .where(eq(accruals.subscriptionId, subscriptionId));
  return BigInt(r!.v);
}

/**
 * Tell the merchant a trial is about to end, once: three days before, or
 * halfway through a trial shorter than six days.
 */
async function announceTrialEnd(ctx: CustomerCtx, s: SubRow, pv: PvRow) {
  const end = s.trialEndsAt!.getTime();
  const notice = Math.min(3 * 24 * HOUR_MS, (end - s.periodAnchor.getTime()) / 2);
  if (s.trialEndingSentAt || s.replacedBy || s.cancelAt || s.scheduledAt || ctx.now.getTime() < end - notice) return;
  await ctx.tx.update(subscriptions).set({ trialEndingSentAt: ctx.now }).where(eq(subscriptions.id, s.id));
  await emit(
    ctx.tx,
    ctx.scope,
    "subscription.trial_ending",
    subPayload(s, { planId: pv.planId, version: pv.version, trialEndsAt: s.trialEndsAt!.toISOString(), firstCharge: firstCharge(s, pv, await discountOf(ctx.tx, s.id)) }),
  );
}

/**
 * The base fee of the current period: the renewal at a period boundary, or
 * after a trial the first charge, for the rest of the first period. Also an
 * overage invoice when one is due.
 */
export async function writeInvoices(db: Db, settings: SettlementSettings, sub: SubRow, pv: PvRow) {
  const periodMs = pv.periodHours! * HOUR_MS;
  await withCustomer(db, sub, async (ctx) => {
    const s = await reloadSub(ctx, sub.id);
    if (s.status === "ended" || s.status === "pending") return;
    // A pull in flight pays the invoice as it stands: nothing may void or extend it until that is known.
    const [inflight] = await ctx.tx
      .select({ id: settlementAttempts.id })
      .from(settlementAttempts)
      .where(and(eq(settlementAttempts.subscriptionId, s.id), eq(settlementAttempts.status, "pending"), isNotNull(settlementAttempts.invoiceId)))
      .limit(1);
    if (inflight) return;
    // Only charges are collected on an autopay plan. They wait across a period boundary: each one was
    // accepted within the signed amount, and the new period has all of it again.
    if (isAutopay(pv)) return;
    if (inTrial(s, ctx.now)) return announceTrialEnd(ctx, s, pv);
    const cur = periodAt(s.periodAnchor, pv.periodHours!, ctx.now);
    const open = await ctx.tx.select().from(invoices).where(and(eq(invoices.subscriptionId, s.id), eq(invoices.status, "open")));

    // Renewal: the first pull after a boundary starts the new on-chain period.
    const newPeriod = cur.start.getTime() > s.periodAnchor.getTime();
    const pastMargin = ctx.now.getTime() >= cur.start.getTime() + settings.boundaryMarginMs;
    // A trial inside this period has just ended: its first charge is due from then.
    const afterTrial = !newPeriod && s.trialEndsAt !== null;
    const dueFrom = afterTrial ? s.trialEndsAt! : cur.start;
    // A subscription that a plan change replaced never renews, whatever its on-chain record says by now.
    const continuing =
      s.replacedBy === null && (s.cancelAt === null || s.cancelAt > dueFrom) && (s.scheduledAt === null || s.scheduledAt > dueFrom);
    if ((afterTrial || (newPeriod && pastMargin)) && continuing) {
      // A signed plan change is on its way to the chain: whether this plan renews depends on it.
      const [changing] = await ctx.tx
        .select({ id: checkoutSessions.id })
        .from(checkoutSessions)
        .where(
          and(
            eq(checkoutSessions.orgId, ctx.scope.orgId),
            eq(checkoutSessions.env, ctx.scope.env),
            eq(checkoutSessions.customerId, s.customerId),
            eq(checkoutSessions.replacesSubscriptionId, s.id),
            eq(checkoutSessions.status, "submitted"),
          ),
        )
        .limit(1);
      if (changing) return;
      const [exists] = await ctx.tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(eq(invoices.subscriptionId, s.id), eq(invoices.periodStart, cur.start), inArray(invoices.kind, ["activation", "renewal"])));
      if (!exists) {
        const invoiceId = newId("inv");
        const kind = afterTrial ? ("activation" as const) : ("renewal" as const);
        await ctx.tx.insert(invoices).values({
          id: invoiceId,
          ...ctx.scope,
          customerId: s.customerId,
          subscriptionId: s.id,
          kind,
          periodStart: cur.start,
          total: 0n,
        });
        let total = 0n;
        if (pv.baseAmount > 0n) {
          await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId, kind: "base", amount: pv.baseAmount });
          total += pv.baseAmount;
          const discount = await discountOf(ctx.tx, s.id);
          const off = discountAmount(discount, pv.baseAmount, periodIndex(s, pv.periodHours!, cur.start));
          if (off > 0n) {
            await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId, kind: "discount", description: describeDiscount(discount!), amount: -off });
            total -= off;
          }
          if (afterTrial) {
            const { free } = trialCharge(pv, trialHoursOf(s), discount);
            await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId, kind: "trial", amount: -free });
            total -= free;
          }
        }
        // Unpaid invoices from the last period: their overage (with any write-off already applied)
        // moves onto this one. An unpaid base fee does not: a period that passed unpaid cannot be
        // charged later (doc 03, fact 7).
        for (const inv of newPeriod ? open : []) {
          const lines = await ctx.tx
            .select()
            .from(invoiceLines)
            .where(and(eq(invoiceLines.invoiceId, inv.id), inArray(invoiceLines.kind, ["overage", "writeoff"])));
          for (const l of lines) {
            await ctx.tx.insert(invoiceLines).values({ ...l, id: newId("il"), invoiceId });
            total += l.amount;
          }
          await ctx.tx.update(invoices).set({ status: "void" }).where(eq(invoices.id, inv.id));
        }
        total += await addLinesFromAccruals(ctx, s.id, invoiceId);
        const paid = total === 0n;
        await ctx.tx
          .update(invoices)
          .set({ total, ...(paid ? { status: "paid" as const, paidAt: ctx.now } : {}) })
          .where(eq(invoices.id, invoiceId));
        // Nothing to pull (a full discount), so no attempt will mark the trial as over.
        if (paid && s.trialEndsAt && !s.trialConvertedAt) await ctx.tx.update(subscriptions).set({ trialConvertedAt: ctx.now }).where(eq(subscriptions.id, s.id));
        await emit(ctx.tx, ctx.scope, "invoice.finalized", {
          invoiceId,
          subscriptionId: s.id,
          customerId: s.customerId,
          kind,
          periodStart: cur.start.toISOString(),
          total: formatBaseUnits(total),
        });
        if (paid && kind === "renewal") await emit(ctx.tx, ctx.scope, "subscription.renewed", subPayload(s, { invoiceId, periodStart: cur.start.toISOString() }));
        return;
      }
    }

    // Overage, collected every `threshold`, and in full shortly before the period ends.
    if (open.length > 0) return;
    const due = await uninvoiced(ctx, s.id);
    if (due <= 0n) return;
    // A subscription replaced by a plan change collects what is owed at once: it grants nothing more.
    // One about to end stopped taking overage (FINAL_COLLECTION_MS), so what it owes now is the last of it.
    const closing = s.replacedBy !== null || inFinalCollection(s, ctx.now) || ctx.now.getTime() >= cur.end.getTime() - settings.closeWindowMs(periodMs);
    if (due < settings.threshold && !closing) return;
    const invoiceId = newId("inv");
    await ctx.tx.insert(invoices).values({
      id: invoiceId,
      ...ctx.scope,
      customerId: s.customerId,
      subscriptionId: s.id,
      kind: "overage",
      periodStart: cur.start,
      total: 0n,
    });
    const total = await addLinesFromAccruals(ctx, s.id, invoiceId);
    await ctx.tx.update(invoices).set({ total }).where(eq(invoices.id, invoiceId));
    await emit(ctx.tx, ctx.scope, "invoice.finalized", {
      invoiceId,
      subscriptionId: s.id,
      customerId: s.customerId,
      kind: "overage",
      periodStart: cur.start.toISOString(),
      total: formatBaseUnits(total),
    });
  });
}

// ------------------------------------------------------------------ pulls

/** What the on-chain ceiling still allows in the period a pull sent now would land in. */
export function ceilingLeft(plan: OnchainPlan, onchain: OnchainSubscription, now: Date): { left: bigint; periodEnd: Date } {
  const len = onchain.periodHours * HOUR_MS;
  const p = periodAt(onchain.currentPeriodStart, onchain.periodHours, now);
  const rolled = p.start.getTime() !== onchain.currentPeriodStart.getTime();
  const pulled = rolled ? 0n : onchain.amountPulledInPeriod;
  const left = plan.amount - pulled;
  return { left: left > 0n ? left : 0n, periodEnd: new Date(p.start.getTime() + len) };
}

async function collect(
  db: Db,
  chain: Chain,
  settings: SettlementSettings,
  sub: SubRow,
  plan: OnchainPlan,
  onchain: OnchainSubscription,
  invoice: InvoiceRow,
  pass: PassContext,
): Promise<boolean> {
  const due = invoice.total - invoice.amountPaid;
  const now = clock.now();
  const { left, periodEnd } = ceilingLeft(plan, onchain, now);
  let amount = due;

  if (invoice.kind === "charge") {
    // A charge may be the first pull after a boundary: like a renewal, let the cluster's clock pass it first.
    const start = periodAt(onchain.currentPeriodStart, onchain.periodHours, now).start;
    if (start > onchain.currentPeriodStart && now.getTime() < start.getTime() + settings.boundaryMarginMs) return false;
    // Never cut or written off: the merchant asked for this amount. It was accepted because it fits, so if
    // it does not, something pulled that we do not know of. It waits for the next period, and we say so.
    if (left < due) {
      pass.held(sub.id, `charge ${invoice.id} needs ${formatBaseUnits(due)}, but the on-chain ceiling has ${formatBaseUnits(left)} left until ${periodEnd.toISOString()}`);
      return false;
    }
  }

  if (left < due && invoice.kind === "topup") {
    // A refill is all or nothing: drop it rather than grant part of it.
    await withCustomer(db, sub, async (ctx) => {
      await ctx.tx
        .update(invoices)
        .set({ status: "void" })
        .where(and(eq(invoices.id, invoice.id), eq(invoices.status, "open")));
    });
    return false;
  }
  if (left < due) {
    // Cut to what the ceiling allows, write off the rest, and stop overage until the period ends (doc 03).
    const cut = due - left;
    amount = left;
    // Only overage may be written off. The ceiling is base fee plus overage cap, so a base fee that
    // does not fit means we misread something: hold the invoice rather than give the period away.
    const [overage] = await db
      .select({ v: sql<string>`coalesce(sum(${invoiceLines.amount}), 0)::text` })
      .from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, invoice.id), inArray(invoiceLines.kind, ["overage", "writeoff"])));
    if (cut > BigInt(overage!.v)) {
      pass.held(sub.id, `invoice ${invoice.id} needs ${formatBaseUnits(due)}, but the on-chain ceiling has ${formatBaseUnits(left)} left and only overage may be written off`);
      return false;
    }
    await withCustomer(db, sub, async (ctx) => {
      const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, invoice.id)).for("update");
      if (!inv || inv.status !== "open" || inv.total - inv.amountPaid !== due) return;
      await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId: inv.id, kind: "writeoff", amount: -cut });
      const total = inv.total - cut;
      await ctx.tx
        .update(invoices)
        .set({ total, ...(total === inv.amountPaid ? { status: "paid" as const, paidAt: ctx.now } : {}) })
        .where(eq(invoices.id, inv.id));
      await ctx.tx.update(subscriptions).set({ overageBlockedUntil: periodEnd }).where(eq(subscriptions.id, sub.id));
    });
  }
  if (amount <= 0n) return false;

  const prepared = await chain.preparePull({ plan, subscriptionAddress: onchain.address, subscriber: sub.wallet!, amount });

  // Record the attempt before it is broadcast. The partial unique index on
  // (invoice_id) where pending refuses a second unresolved attempt.
  const attemptId = await withCustomer(db, sub, async (ctx) => {
    const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, invoice.id)).for("update");
    if (!inv || inv.status !== "open" || inv.total - inv.amountPaid !== amount) return null;
    const [inflight] = await ctx.tx
      .select({ id: settlementAttempts.id })
      .from(settlementAttempts)
      .where(and(eq(settlementAttempts.invoiceId, inv.id), eq(settlementAttempts.status, "pending")));
    if (inflight) return null;
    const [{ n }] = (await ctx.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(settlementAttempts)
      .where(eq(settlementAttempts.invoiceId, inv.id))) as [{ n: number }];
    const id = newId("att");
    await ctx.tx.insert(settlementAttempts).values({
      id,
      ...ctx.scope,
      subscriptionId: sub.id,
      invoiceId: inv.id,
      attempt: n + 1,
      signature: prepared.signature,
      amount,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
      createdAt: ctx.now,
    });
    const s = await reloadSub(ctx, sub.id);
    if (s.trialEndsAt && !s.trialConvertedAt) await ctx.tx.update(subscriptions).set({ trialConvertedAt: ctx.now }).where(eq(subscriptions.id, s.id));
    return id;
  });
  if (!attemptId) return false; // never sent, so it can never land

  const sent = await chain.send(prepared);
  if (!sent.ok && sent.definite) {
    await applyPullOutcome(db, chain, settings, attemptId, { state: "failed", error: sent.error });
    return true;
  }
  // If the send errored without a definite answer, it may still land: the outcome decides.
  const o = await waitForOutcome(chain, prepared.signature, prepared.lastValidBlockHeight, settings.confirmWaitMs, settings.pollMs);
  if (o.state !== "pending") await applyPullOutcome(db, chain, settings, attemptId, o);
  return true;
}

/** Apply the outcome of a pull. Only an attempt that is still pending changes, so this is safe to repeat. */
export async function applyPullOutcome(db: Db, chain: Chain, settings: SettlementSettings, attemptId: string, o: Outcome) {
  if (o.state === "pending") return;
  const [att] = await db.select().from(settlementAttempts).where(eq(settlementAttempts.id, attemptId));
  if (!att || att.status !== "pending") return;
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.id, att.subscriptionId!));

  // Which on-chain period the pull counted against; recorded for `verify` and the finality check.
  const onchain = o.state === "confirmed" && sub!.subscriptionPda ? await chain.getSubscription(sub!.subscriptionPda) : null;
  let error = o.state === "failed" ? o.error : null;
  if (error?.kind === "unknown" && sub!.wallet) {
    // The program has no clear error for a token account the customer closed. That one is theirs to fix.
    const balance = await chain.getTokenBalance(sub!.wallet).catch(() => undefined);
    if (balance === null) error = { ...error, kind: "insufficient_funds" };
  }

  await withCustomer(db, sub!, async (ctx) => {
    const [a] = await ctx.tx.select().from(settlementAttempts).where(eq(settlementAttempts.id, attemptId)).for("update");
    if (!a || a.status !== "pending") return;
    const s = await reloadSub(ctx, a.subscriptionId!);

    if (o.state === "expired") {
      await ctx.tx.update(settlementAttempts).set({ status: "expired", resolvedAt: ctx.now }).where(eq(settlementAttempts.id, a.id));
      return;
    }
    if (o.state === "confirmed") {
      await onPaid(ctx, a, s, onchain, o.finalized);
      return;
    }
    await ctx.tx
      .update(settlementAttempts)
      .set({ status: "failed", resolvedAt: ctx.now, errorKind: error!.kind, errorCode: error!.code, error: error!.message })
      .where(eq(settlementAttempts.id, a.id));
    // Ended while this was in flight: there is nothing left to retry or suspend.
    if (s.status !== "ended") await onFailed(ctx, settings, a, s, error!);
  });
}

/** The period a confirmed pull counted against. A node that has not caught up still shows the one before. */
function pullPeriod(onchain: OnchainSubscription, sentAt: Date): Date {
  const start = onchain.currentPeriodStart;
  return sentAt.getTime() < start.getTime() + onchain.periodHours * HOUR_MS ? start : periodAt(start, onchain.periodHours, sentAt).start;
}

async function onPaid(
  ctx: CustomerCtx,
  a: typeof settlementAttempts.$inferSelect,
  s: SubRow,
  onchain: OnchainSubscription | null,
  finalized: boolean,
) {
  await ctx.tx
    .update(settlementAttempts)
    .set({ status: "confirmed", resolvedAt: ctx.now, onchainPeriodStart: onchain ? pullPeriod(onchain, a.createdAt) : null })
    .where(eq(settlementAttempts.id, a.id));
  const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, a.invoiceId!)).for("update");
  await ctx.tx.insert(payments).values({
    id: newId("pay"),
    ...ctx.scope,
    customerId: s.customerId,
    subscriptionId: s.id,
    invoiceId: inv!.id,
    signature: a.signature,
    amount: a.amount,
    status: finalized ? "finalized" : "confirmed",
    finalizedAt: finalized ? ctx.now : null,
    createdAt: ctx.now,
  });
  const amountPaid = inv!.amountPaid + a.amount;
  const paid = amountPaid >= inv!.total;
  await ctx.tx
    .update(invoices)
    // A voided invoice whose pull still landed keeps its status; the money is recorded against it.
    // One written off when the subscription ended is paid after all.
    .set({ amountPaid, ...(paid && inv!.status !== "void" ? { status: "paid" as const, paidAt: ctx.now } : {}) })
    .where(eq(invoices.id, inv!.id));
  if (paid) {
    const lines = await ctx.tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, inv!.id));
    for (const l of lines) {
      if (l.kind === "overage" && l.accrualId) {
        await ctx.tx.update(accruals).set({ collected: sql`${accruals.collected} + ${l.amount}` }).where(eq(accruals.id, l.accrualId));
      }
      // An automatic top-up: the credits arrive once the money has.
      if (l.kind === "topup" && l.featureId && l.quantity) await grantTopUp(ctx, l.featureId, l.quantity, inv!.id);
    }
  }

  const recovered = s.status === "past_due";
  if (recovered) {
    await ctx.tx
      .update(subscriptions)
      .set({ status: s.cancelAt ? "canceling" : "active", pastDueSince: null, retryCount: 0, nextRetryAt: null })
      .where(eq(subscriptions.id, s.id));
  }
  if (s.pullFailures > 0) await ctx.tx.update(subscriptions).set({ pullFailures: 0, pullRetryAt: null }).where(eq(subscriptions.id, s.id));
  await emit(ctx.tx, ctx.scope, "payment.succeeded", {
    invoiceId: inv!.id,
    subscriptionId: s.id,
    customerId: s.customerId,
    ...kindPayload(inv!),
    amount: formatBaseUnits(a.amount),
    signature: a.signature,
  });
  if (paid && inv!.kind === "renewal" && s.status !== "ended") {
    await emit(ctx.tx, ctx.scope, "subscription.renewed", subPayload(s, { invoiceId: inv!.id, periodStart: inv!.periodStart.toISOString(), recovered }));
  }
}

/** What a payment event is for: the invoice's kind, and for a charge its id under the name the API uses. */
const kindPayload = (inv: InvoiceRow) => ({ kind: inv.kind, ...(inv.kind === "charge" ? { chargeId: inv.id } : {}) });

/** Failures that usually pass by themselves: the network, or a counter read just before it moved. */
const isNetworkKind = (kind: string | null | undefined) => kind === "transient" || kind === "ceiling_reached";

/**
 * Wait after the n-th pull in a row that failed for a reason of ours. Network
 * trouble: the next pass, then 15s, 30s ... up to 5 minutes. Anything we do not
 * recognise: 1m, 2m, 4m ... up to an hour, because a person has to look.
 */
export function pullBackoffMs(kind: ChainError["kind"], failures: number): number {
  if (isNetworkKind(kind)) return failures <= 1 ? 0 : Math.min(15_000 * 2 ** (failures - 2), 5 * 60_000);
  return Math.min(60_000 * 2 ** Math.max(failures - 1, 0), HOUR_MS);
}

/**
 * The failed-payment state machine (doc 03, "When a pull fails"). Only a
 * failure that is plainly the customer's starts it: not enough USDC, or a
 * frozen account.
 */
async function onFailed(ctx: CustomerCtx, settings: SettlementSettings, a: AttemptRow, s: SubRow, error: ChainError) {
  switch (error.kind) {
    // The customer ended it on-chain, or the plan ended.
    case "subscription_cancelled":
    case "plan_expired":
    case "stale_authority":
      await endSubscription(ctx, s.id, error.kind === "subscription_cancelled" ? "canceled" : error.kind);
      return;
    case "insufficient_funds":
    case "account_frozen":
      break;
    // Ours to fix, or not understood. The invoice stays open, the pull backs off, and the operator is
    // told (Alerts.settlement). A record that is really gone is for the reconciler to confirm.
    default: {
      const pullFailures = s.pullFailures + 1;
      const pullRetryAt = new Date(ctx.now.getTime() + pullBackoffMs(error.kind, pullFailures));
      await ctx.tx.update(subscriptions).set({ pullFailures, pullRetryAt }).where(eq(subscriptions.id, s.id));
      return;
    }
  }
  if (s.pullFailures > 0) await ctx.tx.update(subscriptions).set({ pullFailures: 0, pullRetryAt: null }).where(eq(subscriptions.id, s.id));

  const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, a.invoiceId!));
  await emit(ctx.tx, ctx.scope, "payment.failed", {
    invoiceId: a.invoiceId,
    subscriptionId: s.id,
    customerId: s.customerId,
    ...kindPayload(inv!),
    amount: formatBaseUnits(a.amount),
    signature: a.signature,
    reason: error.kind,
    message: describeFailure(error),
  });

  const schedule = settings.retrySchedule;
  // A frozen account will not fix itself on a timer: no automatic retry, end at the grace period's end.
  const retries = error.kind !== "account_frozen";
  if (s.status !== "past_due") {
    const [u] = await ctx.tx
      .update(subscriptions)
      .set({
        status: "past_due",
        pastDueSince: ctx.now,
        retryCount: 0,
        nextRetryAt: retries ? new Date(ctx.now.getTime() + schedule[0]!) : null,
      })
      .where(eq(subscriptions.id, s.id))
      .returning();
    await emit(ctx.tx, ctx.scope, "subscription.past_due", subPayload(u!, { reason: error.kind, nextRetryAt: u!.nextRetryAt?.toISOString() ?? null }));
    return;
  }
  // A frozen account waits for the end of the grace period (checked in settleSubscription).
  if (!retries) {
    await ctx.tx.update(subscriptions).set({ nextRetryAt: null }).where(eq(subscriptions.id, s.id));
    return;
  }
  const retryCount = s.retryCount + 1;
  if (retryCount >= schedule.length) {
    await endSubscription(ctx, s.id, "payment_failed");
    return;
  }
  await ctx.tx
    .update(subscriptions)
    .set({ retryCount, nextRetryAt: new Date(s.pastDueSince!.getTime() + schedule[retryCount]!) })
    .where(eq(subscriptions.id, s.id));
}

// ------------------------------------------------------------------ finality

/**
 * A payment is taken back only after the cluster denied knowing its signature
 * this many times over at least this long. One lagging node is not evidence, and
 * taking back a payment that did happen would charge the customer again.
 */
export const FINALITY_CHECKS = 5;
export const FINALITY_WAIT_MS = 15 * 60_000;
/** Time between those checks; hourly once the waiting is over and we still cannot tell. */
const FINALITY_RECHECK_MS = 3 * 60_000;

/**
 * `confirmed` counts as paid for entitlements; re-check at `finalized` (doc 03).
 * A payment whose transaction disappeared (a dropped fork) is reverted, and its
 * invoice reopened if it can still be collected. A missing signature alone never
 * does that: the amount the program counted for the period has to be short too.
 */
export async function finalizePayments(db: Db, chain: Chain, env: Env) {
  const reverted: TickReport["reverted"] = [];
  const now = clock.now();
  const rows = await db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.env, env),
        eq(payments.status, "confirmed"),
        lte(payments.createdAt, new Date(now.getTime() - 15_000)),
        or(isNull(payments.nextCheckAt), lte(payments.nextCheckAt, now)),
      ),
    )
    .orderBy(sql`coalesce(${payments.nextCheckAt}, ${payments.createdAt})`)
    .limit(200);
  const statuses = rows.length ? await chain.getStatuses(rows.map((r) => r.signature)) : [];
  for (const [i, p] of rows.entries()) {
    const st = statuses[i]!;
    const still = and(eq(payments.id, p.id), eq(payments.status, "confirmed"));
    const finalize = () => db.update(payments).set({ status: "finalized", finalizedAt: now, missingSince: null, missingChecks: 0, nextCheckAt: null }).where(still);

    if (st.state === "finalized") {
      await finalize();
      continue;
    }
    if (st.state === "failed") {
      // Definite: this transaction moved no money.
      if (await revertPayment(db, p, "failed", st.error.message)) reverted.push({ env, paymentId: p.id, signature: p.signature });
      continue;
    }
    if (st.state !== "unknown") {
      await db.update(payments).set({ missingSince: null, missingChecks: 0, nextCheckAt: new Date(now.getTime() + 10_000) }).where(still);
      continue;
    }

    const since = p.missingSince ?? now;
    const checks = p.missingChecks + 1;
    const due = checks >= FINALITY_CHECKS && now.getTime() - since.getTime() >= FINALITY_WAIT_MS;
    if (due) {
      const verdict = await judgeMissing(db, chain, p);
      if (verdict === "landed") {
        await finalize();
        continue;
      }
      if (verdict === "missing") {
        if (await revertPayment(db, p, "expired", "the transaction is no longer on the cluster")) reverted.push({ env, paymentId: p.id, signature: p.signature });
        continue;
      }
    }
    const wait = checks > 2 * FINALITY_CHECKS ? HOUR_MS : FINALITY_RECHECK_MS;
    await db.update(payments).set({ missingSince: since, missingChecks: checks, nextCheckAt: new Date(now.getTime() + wait) }).where(still);
  }
  const unconfirmed = await db
    .select({ env: payments.env, paymentId: payments.id, signature: payments.signature })
    .from(payments)
    .where(
      and(
        eq(payments.env, env),
        eq(payments.status, "confirmed"),
        gte(payments.missingChecks, FINALITY_CHECKS),
        lte(payments.missingSince, new Date(now.getTime() - FINALITY_WAIT_MS)),
      ),
    );
  return { reverted, unconfirmed };
}

/**
 * The cluster has no record of a payment's signature. The program counts what it
 * pulled in the current period, so for a pull that count settles the question.
 */
async function judgeMissing(
  db: Db,
  chain: Chain,
  p: typeof payments.$inferSelect,
): Promise<"landed" | "missing" | "unclear"> {
  const [att] = await db.select().from(settlementAttempts).where(eq(settlementAttempts.signature, p.signature));
  const [sub] = p.subscriptionId ? await db.select().from(subscriptions).where(eq(subscriptions.id, p.subscriptionId)) : [];
  // A plain transfer (a top-up) has no counter; the repeated reads are all there is.
  if (!att || !sub?.subscriptionPda) return "missing";

  const attempts = await db.select().from(settlementAttempts).where(eq(settlementAttempts.subscriptionId, sub.id));
  // The counter may not show these yet, or show them before we do.
  const recent = clock.now().getTime() - 60_000;
  if (attempts.some((a) => a.status === "pending" || (a.id !== att.id && a.resolvedAt !== null && a.resolvedAt.getTime() > recent))) {
    return "unclear";
  }
  const rec = await chain.getSubscription(sub.subscriptionPda);
  if (!rec) return sub.status === "ended" ? "missing" : "unclear";

  const period = att.onchainPeriodStart ?? periodAt(sub.periodAnchor, rec.periodHours, att.createdAt).start;
  if (rec.currentPeriodStart > period) return "unclear"; // the counter has moved on
  if (rec.currentPeriodStart < period) return "missing"; // nothing was ever pulled in that period
  const recorded = attempts
    .filter((a) => a.status === "confirmed" && a.onchainPeriodStart?.getTime() === period.getTime())
    .reduce((sum, a) => sum + a.amount, 0n);
  return recorded - rec.amountPulledInPeriod >= p.amount ? "missing" : "landed";
}

/** Undo everything a payment did. Returns false if it was already judged. */
async function revertPayment(db: Db, p: typeof payments.$inferSelect, attemptStatus: "failed" | "expired", why: string): Promise<boolean> {
  return inCustomerTx(
    db,
    scopeOf(p),
    p.customerId,
    async (ctx) => {
      const [u] = await ctx.tx
        .update(payments)
        .set({ status: "reverted", nextCheckAt: null })
        .where(and(eq(payments.id, p.id), eq(payments.status, "confirmed")))
        .returning();
      if (!u) return false;
      // No longer `confirmed`, so what we say we collected matches the chain again (`verify`).
      await ctx.tx.update(settlementAttempts).set({ status: attemptStatus, error: `reversed: ${why}` }).where(eq(settlementAttempts.signature, p.signature));

      const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, p.invoiceId)).for("update");
      const lines = await ctx.tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, p.invoiceId));
      if (inv!.status === "paid") {
        for (const l of lines) {
          if (l.kind === "overage" && l.accrualId) {
            await ctx.tx.update(accruals).set({ collected: sql`${accruals.collected} - ${l.amount}` }).where(eq(accruals.id, l.accrualId));
          }
        }
        if (lines.some((l) => l.kind === "topup")) await reverseTopUp(ctx, inv!.id);
      }

      // Reopen it only if a live subscription can still be charged for it. A base fee belongs to its
      // own period and cannot be collected in a later one (doc 03, fact 7).
      const [row] = p.subscriptionId
        ? await ctx.tx
            .select({ sub: subscriptions, hours: planVersions.periodHours })
            .from(subscriptions)
            .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
            .where(eq(subscriptions.id, p.subscriptionId))
        : [];
      const live = !!row?.sub.subscriptionPda && (LIVE_STATUSES as readonly string[]).includes(row.sub.status);
      const inPeriod = !!row?.hours && ctx.now.getTime() < inv!.periodStart.getTime() + row.hours * HOUR_MS;
      const collectable = live && (inPeriod || !lines.some((l) => l.kind === "base"));
      await ctx.tx
        .update(invoices)
        .set({
          amountPaid: sql`${invoices.amountPaid} - ${p.amount}`,
          paidAt: null,
          ...(inv!.status === "void" ? {} : { status: collectable ? ("open" as const) : ("uncollectible" as const) }),
        })
        .where(eq(invoices.id, p.invoiceId));
      await emit(ctx.tx, ctx.scope, "payment.failed", {
        invoiceId: p.invoiceId,
        subscriptionId: p.subscriptionId,
        customerId: p.customerId,
        ...kindPayload(inv!),
        amount: formatBaseUnits(p.amount),
        signature: p.signature,
        reason: "reversed",
        message: `This payment was reported before and did not happen: ${why}.`,
      });
      return true;
    },
    { create: false },
  );
}
