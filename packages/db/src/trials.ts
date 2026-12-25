/**
 * Free trials (docs/guide/billing-flows.md, "Trials").
 *
 * The customer signs the subscription at checkout and nothing is pulled, so the
 * first on-chain period starts then, at zero. The trial ends inside that
 * period; the first charge covers the rest of it, and every later period is
 * charged as usual.
 *
 * The program ends a cancelled subscription at the end of its period, which is
 * after the trial. Until the first charge has been attempted we end it earlier,
 * when the trial does, and never pull: `cancellationEnd` is the one place that
 * decides which of the two applies.
 */

import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { PlanDoc } from "@usenummo/config";
import { type BaseUnits, divCeil, formatBaseUnits, HOUR_MS } from "@usenummo/core";
import { type DiscountTerms, discountAmount } from "./discounts.ts";
import { NummoError } from "./errors.ts";
import { checkoutSessions, planVersions, subscriptions } from "./schema.ts";
import type { CustomerCtx } from "./snapshot.ts";
import type { PlanVersionRow, SubscriptionRow } from "./subscriptions.ts";

type TrialState = Pick<SubscriptionRow, "trialEndsAt" | "trialConvertedAt">;

export const inTrial = (s: Pick<SubscriptionRow, "trialEndsAt">, now: Date): boolean => s.trialEndsAt !== null && now < s.trialEndsAt;

/** When a cancellation whose on-chain record ends at `expiresAt` takes effect. */
export function cancellationEnd(s: TrialState, expiresAt: Date): Date {
  return s.trialEndsAt && !s.trialConvertedAt && s.trialEndsAt < expiresAt ? s.trialEndsAt : expiresAt;
}

/** The base-fee lines of a period with a trial at its start: the full fee, the discount, and the free part. */
export function trialCharge(pv: Pick<PlanVersionRow, "baseAmount" | "periodHours">, trialHours: number, discount: DiscountTerms | null) {
  const discounted = discountAmount(discount, pv.baseAmount, 0);
  const net = pv.baseAmount - discounted;
  // ceil(net * trial / period): rounded in the customer's favour, like proration in the core.
  const free: BaseUnits = divCeil(net * BigInt(trialHours), BigInt(pv.periodHours!));
  return { discounted, free, due: net - free };
}

/** Hours of a subscription's trial. */
export const trialHoursOf = (s: Pick<SubscriptionRow, "trialEndsAt" | "periodAnchor">) => Math.round((s.trialEndsAt!.getTime() - s.periodAnchor.getTime()) / HOUR_MS);

/** The first charge after a trial, as webhooks and pages show it. */
export function firstCharge(s: Pick<SubscriptionRow, "trialEndsAt" | "periodAnchor">, pv: PlanVersionRow, discount: DiscountTerms | null) {
  return { at: s.trialEndsAt!.toISOString(), amount: formatBaseUnits(trialCharge(pv, trialHoursOf(s), discount).due) };
}

/** Whether this customer already had a trial, or is confirming a checkout with one. */
async function customerHadTrial(ctx: CustomerCtx, sessionId?: string) {
  const mine = and(eq(subscriptions.orgId, ctx.scope.orgId), eq(subscriptions.env, ctx.scope.env), eq(subscriptions.customerId, ctx.customerId));
  const [had] = await ctx.tx.select({ id: subscriptions.id }).from(subscriptions).where(and(mine, isNotNull(subscriptions.trialEndsAt))).limit(1);
  if (had) return true;
  const [submitted] = await ctx.tx
    .select({ id: checkoutSessions.id })
    .from(checkoutSessions)
    .where(
      and(
        eq(checkoutSessions.orgId, ctx.scope.orgId),
        eq(checkoutSessions.env, ctx.scope.env),
        eq(checkoutSessions.customerId, ctx.customerId),
        eq(checkoutSessions.status, "submitted"),
        isNotNull(checkoutSessions.trialHours),
        sessionId ? ne(checkoutSessions.id, sessionId) : undefined,
      ),
    )
    .limit(1);
  return !!submitted;
}

/** Whether this wallet already had a trial of this plan, in any version, as any customer. */
async function walletHadTrial(ctx: CustomerCtx, wallet: string, planId: string, sessionId: string) {
  const [had] = await ctx.tx
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
    .where(
      and(
        eq(subscriptions.orgId, ctx.scope.orgId),
        eq(subscriptions.env, ctx.scope.env),
        eq(subscriptions.wallet, wallet),
        isNotNull(subscriptions.trialEndsAt),
        eq(planVersions.planId, planId),
      ),
    )
    .limit(1);
  if (had) return true;
  const [submitted] = await ctx.tx
    .select({ id: checkoutSessions.id })
    .from(checkoutSessions)
    .innerJoin(planVersions, eq(planVersions.id, checkoutSessions.planVersionId))
    .where(
      and(
        eq(checkoutSessions.orgId, ctx.scope.orgId),
        eq(checkoutSessions.env, ctx.scope.env),
        eq(checkoutSessions.wallet, wallet),
        eq(checkoutSessions.status, "submitted"),
        isNotNull(checkoutSessions.trialHours),
        ne(checkoutSessions.id, sessionId),
        eq(planVersions.planId, planId),
      ),
    )
    .limit(1);
  return !!submitted;
}

/** The trial a customer would get on this plan now, in hours, or null. The wallet is only known at checkout. */
export async function offeredTrial(ctx: CustomerCtx, pv: PlanVersionRow): Promise<number | null> {
  const hours = (pv.document as Partial<PlanDoc>).trialHours ?? null;
  return hours !== null && !(await customerHadTrial(ctx)) ? hours : null;
}

/**
 * Refuse a checkout's trial if the customer, or this wallet on this plan, had
 * one. With `lock`, hold the wallet and plan until commit, so two customers
 * signing with one wallet cannot both get it.
 */
export async function requireTrial(ctx: CustomerCtx, s: { id: string }, wallet: string, planId: string, opts: { lock?: boolean } = {}) {
  if (opts.lock) {
    await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`trial:${ctx.scope.orgId}:${ctx.scope.env}:${planId}:${wallet}`}, 0))`);
  }
  if (await customerHadTrial(ctx, s.id)) throw new NummoError("trial_not_available", "You have already had a free trial.");
  if (await walletHadTrial(ctx, wallet, planId, s.id)) throw new NummoError("trial_not_available", "This wallet has already had a free trial of this plan.");
}
