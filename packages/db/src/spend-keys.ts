/**
 * Spend keys: what an agent, or anyone a customer trusts with part of their
 * balance, sends instead of a wallet transaction (docs/guide/agent-credits.md).
 *
 * Limits are checked and counted inside the customer transaction that already
 * serialises a customer's usage (./snapshot.ts), so parallel calls cannot pass a
 * budget together. They are measured in the units a balance is spent in: credits
 * for a feature drawn from a credit system, the feature's own units otherwise.
 */

import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { formatQty, mulQtyUp, type Qty, qty } from "@usenummo/core";
import { hashKey } from "./auth.ts";
import type { Db, DbOrTx, Env, Scope, Tx } from "./client.ts";
import { NummoError } from "./errors.ts";
import { newId } from "./ids.ts";
import { locks, spendKeyLocks, spendKeys, spendKeyUsage } from "./schema.ts";
import { clock, type CustomerCtx, inCustomerTx } from "./snapshot.ts";

export const SPEND_KEY_PREFIX = "nummo_ck_";

export const BUDGET_WINDOWS = ["hour", "day", "week", "month", "total"] as const;
export type BudgetWindow = (typeof BUDGET_WINDOWS)[number];

export type SpendKeyRow = typeof spendKeys.$inferSelect;

export type SpendKeyInput = {
  customerId: string;
  name?: string | null;
  /** Features the key may use; a credit system stands for everything drawn from it. Omit for any. */
  features?: string[] | null;
  maxPerRequest?: string | null;
  budget?: { amount: string; window: BudgetWindow } | null;
  expiresAt?: Date | null;
  /** Let the key run into billed overage. Off by default: a key spends what is there. */
  allowOverage?: boolean;
};

export type SpendKeyView = {
  id: string;
  customerId: string;
  name: string | null;
  prefix: string;
  features: string[] | null;
  maxPerRequest: string | null;
  /** `spent` is this window's usage, without open locks. `resetsAt` is null for "total". */
  budget: { amount: string; window: BudgetWindow; spent: string; resetsAt: string | null } | null;
  allowOverage: boolean;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

/** The UTC window `now` falls in: hours, days, weeks from Monday, calendar months, or all time. */
export function budgetPeriod(window: BudgetWindow | null, now: Date): { start: Date; end: Date | null } {
  const [y, m, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  const span = (start: number, end: number) => ({ start: new Date(start), end: new Date(end) });
  switch (window) {
    case "hour":
      return span(Date.UTC(y, m, d, now.getUTCHours()), Date.UTC(y, m, d, now.getUTCHours() + 1));
    case "day":
      return span(Date.UTC(y, m, d), Date.UTC(y, m, d + 1));
    case "week": {
      const monday = d - ((now.getUTCDay() + 6) % 7);
      return span(Date.UTC(y, m, monday), Date.UTC(y, m, monday + 7));
    }
    case "month":
      return span(Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1));
    default:
      return { start: new Date(0), end: null };
  }
}

const windowOf = (k: SpendKeyRow) => k.budgetWindow as BudgetWindow | null;
const isLive = (k: SpendKeyRow, now: Date) => k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now);

// ------------------------------------------------------------------ managing keys

/** Store a new key for a customer that exists. The plain key is returned once and never stored. */
export async function insertSpendKey(tx: DbOrTx, scope: Scope, input: SpendKeyInput) {
  const key = `${SPEND_KEY_PREFIX}${scope.env}_${randomBytes(24).toString("base64url")}`;
  const [row] = await tx
    .insert(spendKeys)
    .values({
      id: newId("ck"),
      ...scope,
      customerId: input.customerId,
      keyHash: hashKey(key),
      prefix: key.slice(0, 18),
      name: input.name ?? null,
      features: input.features ?? null,
      maxPerRequest: input.maxPerRequest ?? null,
      budgetAmount: input.budget?.amount ?? null,
      budgetWindow: input.budget?.window ?? null,
      allowOverage: input.allowOverage ?? false,
      expiresAt: input.expiresAt ?? null,
    })
    .returning();
  return { key, row: row! };
}

function positive(value: string, field: string) {
  let q: Qty;
  try {
    q = qty(value);
  } catch {
    throw new NummoError("invalid_request", `${field} must be a decimal string with up to 9 places`);
  }
  if (q <= 0n) throw new NummoError("invalid_request", `${field} must be greater than 0`);
}

/** POST /v1/keys */
export async function createSpendKey(db: Db, scope: Scope, input: SpendKeyInput): Promise<SpendKeyView & { key: string }> {
  if (input.maxPerRequest) positive(input.maxPerRequest, "maxPerRequest");
  if (input.budget) positive(input.budget.amount, "budget.amount");
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    for (const f of input.features ?? []) {
      if (!ctx.catalog.features.has(f)) throw new NummoError("feature_not_found", `feature ${f} not found`);
    }
    if (input.expiresAt && input.expiresAt <= ctx.now) throw new NummoError("invalid_request", "expiresAt is in the past");
    const { key, row } = await insertSpendKey(ctx.tx, scope, input);
    return { ...(await view(ctx.tx, row, ctx.now)), key };
  });
}

async function usedIn(tx: DbOrTx, k: SpendKeyRow, start: Date): Promise<Qty> {
  const [u] = await tx
    .select({ used: spendKeyUsage.used })
    .from(spendKeyUsage)
    .where(and(eq(spendKeyUsage.keyId, k.id), eq(spendKeyUsage.windowStart, start)));
  return qty(u?.used ?? "0");
}

async function view(tx: DbOrTx, k: SpendKeyRow, now: Date): Promise<SpendKeyView> {
  const period = budgetPeriod(windowOf(k), now);
  const [last] = await tx.select({ at: sql<Date | null>`max(${spendKeyUsage.updatedAt})`.mapWith(spendKeyUsage.updatedAt) }).from(spendKeyUsage).where(eq(spendKeyUsage.keyId, k.id));
  return {
    id: k.id,
    customerId: k.customerId,
    name: k.name,
    prefix: k.prefix,
    features: k.features as string[] | null,
    maxPerRequest: k.maxPerRequest === null ? null : formatQty(qty(k.maxPerRequest)),
    budget:
      k.budgetAmount === null
        ? null
        : { amount: formatQty(qty(k.budgetAmount)), window: windowOf(k)!, spent: formatQty(await usedIn(tx, k, period.start)), resetsAt: period.end?.toISOString() ?? null },
    allowOverage: k.allowOverage,
    createdAt: k.createdAt.toISOString(),
    expiresAt: k.expiresAt?.toISOString() ?? null,
    revokedAt: k.revokedAt?.toISOString() ?? null,
    lastUsedAt: last?.at?.toISOString() ?? null,
  };
}

/** GET /v1/keys: newest first, revoked and expired ones included. */
export async function listSpendKeys(db: Db, scope: Scope, q: { customerId?: string; limit?: number } = {}): Promise<SpendKeyView[]> {
  const rows = await db
    .select()
    .from(spendKeys)
    .where(and(eq(spendKeys.orgId, scope.orgId), eq(spendKeys.env, scope.env), q.customerId ? eq(spendKeys.customerId, q.customerId) : undefined))
    .orderBy(desc(spendKeys.createdAt), desc(spendKeys.id))
    .limit(Math.min(Math.max(q.limit ?? 100, 1), 500));
  const now = clock.now();
  return Promise.all(rows.map((k) => view(db, k, now)));
}

/** DELETE /v1/keys/:id. Revoking twice keeps the first time. */
export async function revokeSpendKey(db: Db, scope: Scope, id: string): Promise<{ id: string; revokedAt: string }> {
  const [row] = await db
    .update(spendKeys)
    .set({ revokedAt: sql`coalesce(${spendKeys.revokedAt}, ${clock.now()})` })
    .where(and(eq(spendKeys.orgId, scope.orgId), eq(spendKeys.env, scope.env), eq(spendKeys.id, id)))
    .returning({ id: spendKeys.id, revokedAt: spendKeys.revokedAt });
  if (!row) throw new NummoError("not_found", `key ${id} not found`);
  return { id: row.id, revokedAt: row.revokedAt!.toISOString() };
}

// ------------------------------------------------------------------ spending with a key

/** One message for every reason, so a caller cannot tell a revoked key from a made-up one. */
const invalidKey = () => new NummoError("invalid_key", "this spend key is unknown, revoked or expired");

/** The live key behind a secret. Scoped: a key of another organization or environment is unknown here. */
export async function resolveSpendKey(db: DbOrTx, scope: Scope, secret: string): Promise<SpendKeyRow> {
  const [row] = await db
    .select()
    .from(spendKeys)
    .where(and(eq(spendKeys.orgId, scope.orgId), eq(spendKeys.env, scope.env), eq(spendKeys.keyHash, hashKey(secret))));
  if (!row || !isLive(row, clock.now())) throw invalidKey();
  return row;
}

/** Which key usage is spent with: its id, or the key itself. */
export type KeyRef = { keyId?: string; key?: string };

/** The key named by an operation on a customer, live or not. */
export async function requireKey(tx: DbOrTx, scope: Scope, customerId: string, ref: KeyRef): Promise<SpendKeyRow> {
  const [row] = await tx
    .select()
    .from(spendKeys)
    .where(
      and(
        eq(spendKeys.orgId, scope.orgId),
        eq(spendKeys.env, scope.env),
        eq(spendKeys.customerId, customerId),
        ref.keyId ? eq(spendKeys.id, ref.keyId) : undefined,
        ref.key ? eq(spendKeys.keyHash, hashKey(ref.key)) : undefined,
      ),
    );
  if (!row) throw invalidKey();
  return row;
}

export async function keyInCtx(ctx: CustomerCtx, ref: KeyRef): Promise<SpendKeyRow | null> {
  return ref.keyId || ref.key ? requireKey(ctx.tx, ctx.scope, ctx.customerId, ref) : null;
}

function costOf(ctx: CustomerCtx, featureId: string, value: Qty): Qty {
  const credit = ctx.catalog.creditRates.get(featureId);
  return credit ? mulQtyUp(value, credit.rate) : value;
}

/** May this key spend `value` units of a feature now? Throws `invalid_key`, `forbidden` or `budget_exceeded`. */
export async function authorizeKey(ctx: CustomerCtx, k: SpendKeyRow, featureId: string, value: Qty) {
  if (!isLive(k, ctx.now)) throw invalidKey();
  const allowed = k.features as string[] | null;
  const credit = ctx.catalog.creditRates.get(featureId)?.creditFeatureId;
  if (allowed && !allowed.includes(featureId) && !(credit && allowed.includes(credit))) {
    throw new NummoError("forbidden", `this key may not use ${featureId}`);
  }
  const requested = costOf(ctx, featureId, value);
  if (k.maxPerRequest !== null && requested > qty(k.maxPerRequest)) {
    const limit = formatQty(qty(k.maxPerRequest));
    throw new NummoError("budget_exceeded", `this key may spend ${limit} per request, and this one needs ${formatQty(requested)}`, {
      limit,
      window: "request",
      spent: "0",
      requested: formatQty(requested),
      resetsAt: null,
    });
  }
  if (k.budgetAmount === null) return;
  const period = budgetPeriod(windowOf(k), ctx.now);
  const [open] = await ctx.tx
    .select({ held: sql<string>`coalesce(sum(${spendKeyLocks.held}), 0)::text` })
    .from(spendKeyLocks)
    .innerJoin(locks, and(eq(locks.orgId, spendKeyLocks.orgId), eq(locks.env, spendKeyLocks.env), eq(locks.lockId, spendKeyLocks.lockId)))
    .where(and(eq(spendKeyLocks.keyId, k.id), eq(locks.status, "held")));
  const spent = (await usedIn(ctx.tx, k, period.start)) + qty(open!.held);
  const limit = qty(k.budgetAmount);
  if (spent + requested > limit) {
    const window = windowOf(k)!;
    throw new NummoError("budget_exceeded", `this key's budget is ${formatQty(limit)}${window === "total" ? " in all" : ` per ${window}`}, of which ${formatQty(spent)} is spent`, {
      limit: formatQty(limit),
      window,
      spent: formatQty(spent),
      requested: formatQty(requested),
      resetsAt: period.end?.toISOString() ?? null,
    });
  }
}

/** Count recorded usage against the key's window. */
export async function countKeyUsage(ctx: CustomerCtx, k: SpendKeyRow, featureId: string, value: Qty) {
  const used = formatQty(costOf(ctx, featureId, value));
  await ctx.tx
    .insert(spendKeyUsage)
    .values({ keyId: k.id, windowStart: budgetPeriod(windowOf(k), ctx.now).start, used, updatedAt: ctx.now })
    .onConflictDoUpdate({
      target: [spendKeyUsage.keyId, spendKeyUsage.windowStart],
      set: { used: sql`${spendKeyUsage.used} + ${used}::numeric`, updatedAt: ctx.now },
    });
}

/** Remember which key a lock was taken with: its hold counts against the budget until it is finalized or expires. */
export async function holdKeyBudget(ctx: CustomerCtx, k: SpendKeyRow, lockId: string, featureId: string, value: Qty) {
  await ctx.tx.insert(spendKeyLocks).values({ ...ctx.scope, lockId, keyId: k.id, held: formatQty(costOf(ctx, featureId, value)) });
}

export async function keyOfLock(tx: Tx, scope: Scope, lockId: string): Promise<string | undefined> {
  const [l] = await tx
    .select({ keyId: spendKeyLocks.keyId })
    .from(spendKeyLocks)
    .where(and(eq(spendKeyLocks.orgId, scope.orgId), eq(spendKeyLocks.env, scope.env), eq(spendKeyLocks.lockId, lockId)));
  return l?.keyId;
}

/** Whether a customer has a key that still works. */
export async function hasLiveKey(tx: DbOrTx, scope: { orgId: string; env: Env }, customerId: string, now: Date): Promise<boolean> {
  const [k] = await tx
    .select({ id: spendKeys.id })
    .from(spendKeys)
    .where(
      and(
        eq(spendKeys.orgId, scope.orgId),
        eq(spendKeys.env, scope.env),
        eq(spendKeys.customerId, customerId),
        isNull(spendKeys.revokedAt),
        or(isNull(spendKeys.expiresAt), gt(spendKeys.expiresAt, now)),
      ),
    )
    .limit(1);
  return !!k;
}
