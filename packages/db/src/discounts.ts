/**
 * Discount codes (docs/guide/pricing-config.md, "Discount codes").
 *
 * A code lowers the base fee we pull. The on-chain ceiling stays what the plan
 * says, so a discount never needs another signature when it runs out.
 *
 * A use is counted when the customer submits a signed checkout, under a lock on
 * the code, so `maxRedemptions` holds however many customers sign at once. A
 * checkout that fails gives its use back. The terms are copied then: later
 * config changes, or removing the code, do not touch a running discount.
 */

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { type DiscountDoc, normalizeCode } from "@usenummo/config";
import { type BaseUnits, divCeil, formatBaseUnits, periodAt, qty, QTY_SCALE } from "@usenummo/core";
import type { DbOrTx, Scope } from "./client.ts";
import { NummoError } from "./errors.ts";
import { discountRedemptions, envSettings, subscriptions } from "./schema.ts";
import type { CustomerCtx } from "./snapshot.ts";
import type { PlanVersionRow, SubscriptionRow } from "./subscriptions.ts";

export type DiscountTerms = Pick<DiscountDoc, "code" | "percentOff" | "amountOff" | "periods" | "plans"> & {
  /** Moved from the subscription a plan change replaces: not a new use of the code. */
  carried?: boolean;
};

/** What the discount takes off `base` in the k-th billing period, counted from 0. Rounded up, in the customer's favour; never more than `base`. */
export function discountAmount(t: DiscountTerms | null | undefined, base: BaseUnits, period: number): BaseUnits {
  if (!t || base <= 0n || (t.periods !== "forever" && period >= t.periods)) return 0n;
  const off = t.percentOff !== null ? divCeil(base * qty(t.percentOff), 100n * QTY_SCALE) : BigInt(t.amountOff ?? 0);
  return off < base ? off : base;
}

/** "LAUNCH20, 20% off", for invoice lines and pages. */
export function describeDiscount(t: DiscountTerms): string {
  return `${t.code}, ${t.percentOff !== null ? `${t.percentOff}%` : `${formatBaseUnits(BigInt(t.amountOff ?? 0))} USDC`} off`;
}

const unavailable = (message: string, reason: string) => new NummoError("discount_not_available", message, { reason });

const appliesTo = (t: Pick<DiscountDoc, "plans">, pv: PlanVersionRow) => pv.baseAmount > 0n && (t.plans === null || t.plans.includes(pv.planId));

/** Rows of this code that hold one of its uses. */
const counted = (scope: Scope, code: string) =>
  and(
    eq(discountRedemptions.orgId, scope.orgId),
    eq(discountRedemptions.env, scope.env),
    eq(discountRedemptions.code, code),
    inArray(discountRedemptions.status, ["reserved", "redeemed"]),
  );

/** The code's terms, if this customer may use it on this plan now. Throws `discount_not_available` with the reason. */
export async function findDiscount(ctx: CustomerCtx, rawCode: string, pv: PlanVersionRow, subscriptionId?: string | null): Promise<DiscountTerms> {
  const code = normalizeCode(rawCode);
  const [row] = await ctx.tx
    .select({ discounts: envSettings.discounts })
    .from(envSettings)
    .where(and(eq(envSettings.orgId, ctx.scope.orgId), eq(envSettings.env, ctx.scope.env)));
  const d = ((row?.discounts ?? []) as DiscountDoc[]).find((x) => x.code === code);
  if (!d) throw unavailable("That code is not valid.", "unknown");
  if (d.expiresAt !== null && ctx.now >= new Date(d.expiresAt)) throw unavailable(`The code ${code} has expired.`, "expired");
  if (!appliesTo(d, pv)) throw unavailable(`The code ${code} does not work on this plan.`, "plan");

  const others = subscriptionId ? ne(discountRedemptions.subscriptionId, subscriptionId) : undefined;
  const [mine] = await ctx.tx
    .select({ id: discountRedemptions.subscriptionId })
    .from(discountRedemptions)
    .innerJoin(subscriptions, eq(subscriptions.id, discountRedemptions.subscriptionId))
    .where(and(counted(ctx.scope, code), eq(subscriptions.customerId, ctx.customerId), others))
    .limit(1);
  if (mine) throw unavailable(`You have already used the code ${code}.`, "used");
  if (d.maxRedemptions !== null) {
    const [r] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(discountRedemptions).where(and(counted(ctx.scope, code), others));
    if (r!.n >= d.maxRedemptions) throw unavailable(`The code ${code} has been used up.`, "limit");
  }
  return { code, percentOff: d.percentOff, amountOff: d.amountOff, periods: d.periods, plans: d.plans };
}

/**
 * Take one use of the code for a checkout about to be sent. Checked again here
 * with the code locked until commit, so two customers cannot both take the last
 * one. The customer's row lock is already held; the code's lock comes after it.
 */
export async function reserveDiscount(ctx: CustomerCtx, terms: DiscountTerms, pv: PlanVersionRow, subscriptionId: string) {
  if (terms.carried) return; // recorded when the new subscription starts
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`discount:${ctx.scope.orgId}:${ctx.scope.env}:${terms.code}`}, 0))`);
  await findDiscount(ctx, terms.code, pv, subscriptionId);
  const row = { code: terms.code, terms, status: "reserved" as const, createdAt: ctx.now };
  await ctx.tx
    .insert(discountRedemptions)
    .values({ subscriptionId, ...ctx.scope, ...row })
    .onConflictDoUpdate({ target: discountRedemptions.subscriptionId, set: row });
}

/** The checkout landed (or did not): keep the use, or give it back. */
export async function settleDiscount(ctx: CustomerCtx, terms: DiscountTerms | null, subscriptionId: string, landed: boolean) {
  if (!terms) return;
  if (!terms.carried) {
    await ctx.tx.update(discountRedemptions).set({ status: landed ? "redeemed" : "released" }).where(eq(discountRedemptions.subscriptionId, subscriptionId));
  } else if (landed) {
    await ctx.tx
      .insert(discountRedemptions)
      .values({ subscriptionId, ...ctx.scope, code: terms.code, terms, status: "carried", createdAt: ctx.now })
      .onConflictDoNothing();
  }
}

/** The discount running on a subscription, if any. */
export async function discountOf(tx: DbOrTx, subscriptionId: string): Promise<DiscountTerms | null> {
  const [row] = await tx
    .select({ terms: discountRedemptions.terms })
    .from(discountRedemptions)
    .where(and(eq(discountRedemptions.subscriptionId, subscriptionId), inArray(discountRedemptions.status, ["redeemed", "carried"])));
  return (row?.terms as DiscountTerms | undefined) ?? null;
}

/** Which billing period of a subscription `at` falls in, counted from 0. */
export function periodIndex(sub: Pick<SubscriptionRow, "periodAnchor">, periodHours: number, at: Date): number {
  return Math.round((periodAt(sub.periodAnchor, periodHours, at).start.getTime() - sub.periodAnchor.getTime()) / (periodHours * 3_600_000));
}

/**
 * What is left of a subscription's discount for the plan that replaces it, once
 * `used` of its periods are over: a customer who upgrades keeps "20% off
 * forever". Null when it has run out or the code does not cover the new plan.
 */
export async function carriedDiscount(tx: DbOrTx, subscriptionId: string, pv: PlanVersionRow, used: number): Promise<DiscountTerms | null> {
  const t = await discountOf(tx, subscriptionId);
  if (!t || !appliesTo(t, pv)) return null;
  const periods = t.periods === "forever" ? t.periods : t.periods - used;
  return periods === "forever" || periods > 0 ? { ...t, periods, carried: true } : null;
}
