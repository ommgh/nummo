/**
 * x402 and MPP payments in progress. An intent is written before a payment is
 * settled, so a crash or a timeout leaves a record that can be reconciled, and
 * its unique credential hash is what makes one transfer count once.
 *
 * Statuses are described on the table (./schema.ts).
 */

import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import { formatBaseUnits, formatQty, qty } from "@usenummo/core";
import type { Db, DbOrTx, Scope } from "./client.ts";
import { newId } from "./ids.ts";
import { paymentIntents } from "./schema.ts";

export type PaymentIntentRow = typeof paymentIntents.$inferSelect;

/** How long one request may work on a payment before another may take it over. Longer than pay-kit waits for the chain. */
const LEASE_MS = 3 * 60_000;

export type IntentDetails = {
  /** pay_per_use: the usage event to record. */
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  /**
   * pay_per_use: whether the caller got what they paid for. Unset means "as soon
   * as it is recorded", which is true except after a failure in between.
   */
  served?: boolean;
};

export type IntentOffer = {
  protocol: "x402" | "mpp";
  kind: "topup" | "pay_per_use";
  /** Null: whoever's wallet pays. */
  customerId: string | null;
  featureId: string;
  quantity: string;
  amount: bigint;
  payTo: string;
  details?: IntentDetails;
};

export type Reservation =
  /** `created` tells the request that first presented the payment from one that took it over. */
  | { state: "mine"; intent: PaymentIntentRow; created: boolean }
  | { state: "busy"; intent: PaymentIntentRow }
  /** Already used. `owed` is true, once, when it was recorded but the caller never served. `intent` is null when it is another organization's. */
  | { state: "used"; intent: PaymentIntentRow | null; owed: boolean };

/** Take a payment credential to settle it. Exactly one concurrent caller gets "mine". */
export async function reserveIntent(db: Db, scope: Scope, credentialHash: string, offer: IntentOffer, now = new Date()): Promise<Reservation> {
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  return db.transaction(async (tx) => {
    const [fresh] = await tx
      .insert(paymentIntents)
      .values({ id: newId(offer.kind === "topup" ? "pur" : "pi"), ...scope, credentialHash, ...offer, leaseUntil, createdAt: now })
      .onConflictDoNothing()
      .returning();
    if (fresh) return { state: "mine", intent: fresh, created: true };

    const [row] = await tx.select().from(paymentIntents).where(eq(paymentIntents.credentialHash, credentialHash)).for("update");
    // The row we collided with was refused and removed in between: the caller retries.
    if (!row) return { state: "used", intent: null, owed: false };
    if (row.orgId !== scope.orgId || row.env !== scope.env) return { state: "used", intent: null, owed: false };
    const update = async (set: Partial<PaymentIntentRow>) => (await tx.update(paymentIntents).set(set).where(eq(paymentIntents.id, row.id)).returning())[0]!;

    const sameOffer = row.kind === offer.kind && row.featureId === offer.featureId;
    if (row.status === "recorded") {
      const owed = sameOffer && (row.details as IntentDetails | null)?.served === false;
      return { state: "used", intent: owed ? await update({ details: { ...(row.details as IntentDetails), served: true } }) : row, owed };
    }
    if (row.leaseUntil > now) return { state: "busy", intent: row };
    // Nothing was signed, so nothing was sent: start over with what is on offer now.
    if (!row.signature) {
      const { protocol, kind, customerId, featureId, quantity, amount, payTo, details = null } = offer;
      const again = { protocol, kind, customerId, featureId, quantity, amount, payTo, details, status: "pending", error: null, resolvedAt: null, createdAt: now, leaseUntil };
      return { state: "mine", intent: await update(again), created: false };
    }
    // It was sent for something else. It cannot be moved to another purchase.
    if (!sameOffer) return { state: "used", intent: row, owed: false };
    return { state: "mine", intent: await update({ leaseUntil }), created: false };
  });
}

/** Remember a payment's transaction signature. Called after signing and before sending. */
export async function noteIntentSigned(db: DbOrTx, credentialHash: string, signature: string): Promise<boolean> {
  const rows = await db.update(paymentIntents).set({ signature }).where(eq(paymentIntents.credentialHash, credentialHash)).returning({ id: paymentIntents.id });
  return rows.length > 0;
}

export async function getIntent(db: DbOrTx, id: string): Promise<PaymentIntentRow | null> {
  const [row] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, id));
  return row ?? null;
}

/** Change an intent and let go of it. */
export async function updateIntent(
  db: DbOrTx,
  id: string,
  set: Partial<Pick<PaymentIntentRow, "status" | "signature" | "wallet" | "error" | "details">>,
  opts: { keepLease?: boolean } = {},
) {
  const now = new Date();
  await db
    .update(paymentIntents)
    .set({ ...set, ...(opts.keepLease ? {} : { leaseUntil: now }), ...(set.status === "recorded" || set.status === "failed" ? { resolvedAt: now } : {}) })
    .where(eq(paymentIntents.id, id));
}

/** Forget a credential that was refused before anything was signed, so junk headers do not fill the table. */
export async function dropIntent(db: DbOrTx, id: string) {
  await db.delete(paymentIntents).where(and(eq(paymentIntents.id, id), eq(paymentIntents.status, "pending"), isNull(paymentIntents.signature)));
}

const OPEN = ["pending", "settled"];

/** Take over one unresolved intent nobody is working on, or null. */
export async function claimIntent(db: Db, id: string, now = new Date()): Promise<PaymentIntentRow | null> {
  const [row] = await db
    .update(paymentIntents)
    .set({ leaseUntil: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(paymentIntents.id, id), inArray(paymentIntents.status, OPEN), lte(paymentIntents.leaseUntil, now)))
    .returning();
  return row ?? null;
}

export type UnresolvedIntent = {
  id: string;
  kind: "topup" | "pay_per_use";
  protocol: "x402" | "mpp";
  /** `pending`: may or may not have moved money. `settled`: it did, and it is not in the ledger yet. */
  status: "pending" | "settled";
  customerId: string | null;
  wallet: string | null;
  featureId: string;
  quantity: string;
  amount: string;
  payTo: string;
  signature: string | null;
  error: string | null;
  /** A request is working on it now. */
  inProgress: boolean;
  createdAt: string;
};

/** Payments whose outcome is not settled in the ledger, oldest first. Without a scope, every organization's. */
export async function listUnresolvedIntents(db: Db, scope?: Scope, limit = 100): Promise<UnresolvedIntent[]> {
  const rows = await db
    .select()
    .from(paymentIntents)
    .where(and(scope && eq(paymentIntents.orgId, scope.orgId), scope && eq(paymentIntents.env, scope.env), inArray(paymentIntents.status, OPEN)))
    .orderBy(asc(paymentIntents.createdAt))
    .limit(limit);
  const now = new Date();
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind as UnresolvedIntent["kind"],
    protocol: r.protocol as UnresolvedIntent["protocol"],
    status: r.status as UnresolvedIntent["status"],
    customerId: r.customerId,
    wallet: r.wallet,
    featureId: r.featureId,
    quantity: formatQty(qty(r.quantity)),
    amount: formatBaseUnits(r.amount),
    payTo: r.payTo,
    signature: r.signature,
    error: r.error,
    inProgress: r.leaseUntil > now,
    createdAt: r.createdAt.toISOString(),
  }));
}
