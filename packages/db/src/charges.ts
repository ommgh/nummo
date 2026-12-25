/**
 * Autopay charges (docs/guide/billing-flows.md, "Autopay charges").
 *
 * For a merchant that works out its own bills: the customer signs one plan with
 * a cap and no price, and `POST /v1/charges` collects amounts under it. A charge
 * is an invoice of kind `charge` on that subscription, so the settlement worker
 * collects it like any other, with the attempt recorded before it is sent and
 * the same retries.
 *
 * A charge is accepted only if it fits: the signed cap, less what was collected
 * this on-chain period, less every charge still waiting. Both are read under
 * the customer's row lock, so charges made at the same time cannot add up to
 * more than the customer signed.
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { PlanDoc } from "@usenummo/config";
import { describePeriod, formatBaseUnits, periodAt } from "@usenummo/core";
import type { Db, DbOrTx, Scope, Tx } from "./client.ts";
import { NummoError } from "./errors.ts";
import { newId } from "./ids.ts";
import { invoiceLines, invoices, payments, settlementAttempts, subscriptions } from "./schema.ts";
import { type CustomerCtx, inCustomerTx, inFinalCollection } from "./snapshot.ts";
import { emit, liveSubscriptions, type PlanVersionRow, type SubscriptionRow } from "./subscriptions.ts";

type InvoiceRow = typeof invoices.$inferSelect;
type AttemptRow = typeof settlementAttempts.$inferSelect;

export const isAutopay = (pv: Pick<PlanVersionRow, "document">): boolean => !!(pv.document as Partial<PlanDoc>).autopay;

/** What the customer signed and how much of it is spoken for in the period `now` falls in. */
export async function autopayUsage(tx: DbOrTx, sub: SubscriptionRow, pv: PlanVersionRow, now: Date) {
  const period = periodAt(sub.periodAnchor, pv.periodHours!, now);
  const cap = pv.ceilingAmount!;
  const [u] = await tx
    .select({ v: sql<string>`coalesce(sum(${settlementAttempts.amount}), 0)::text` })
    .from(settlementAttempts)
    .where(
      and(
        eq(settlementAttempts.subscriptionId, sub.id),
        eq(settlementAttempts.status, "confirmed"),
        // The on-chain period is unknown when the record could not be read back: go by when it was sent.
        sql`coalesce(${settlementAttempts.onchainPeriodStart}, ${settlementAttempts.createdAt}) >= ${period.start}`,
      ),
    );
  // A charge whose transaction is in flight is still an open invoice, so it is counted here until it is paid.
  const [q] = await tx
    .select({ v: sql<string>`coalesce(sum(${invoices.total} - ${invoices.amountPaid}), 0)::text` })
    .from(invoices)
    .where(and(eq(invoices.subscriptionId, sub.id), eq(invoices.status, "open")));
  const used = BigInt(u!.v);
  const queued = BigInt(q!.v);
  const left = cap - used - queued;
  return { cap, used, queued, remaining: left > 0n ? left : 0n, periodStart: period.start, resetsAt: period.end };
}

/** The customer's signed autopay subscription; the newest, if they have more than one. */
async function autopaySubscription(ctx: CustomerCtx) {
  const live = (await liveSubscriptions(ctx)).filter((l) => isAutopay(l.pv) && l.sub.subscriptionPda !== null);
  return live.sort((a, b) => b.sub.createdAt.getTime() - a.sub.createdAt.getTime())[0] ?? null;
}

/** JSON with sorted keys, to compare a repeated request with the first: jsonb does not keep key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export type ChargeInput = {
  customerId: string;
  /** Base units. */
  amount: bigint;
  description: string;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
};

const byKey = (scope: Scope, key: string) => and(eq(invoices.orgId, scope.orgId), eq(invoices.env, scope.env), eq(invoices.idempotencyKey, key));

/** POST /v1/charges: queue an amount for collection from the customer's signed allowance. */
export async function createCharge(db: Db, scope: Scope, input: ChargeInput) {
  if (input.amount <= 0n) throw new NummoError("invalid_request", "amount must be greater than 0");
  const replay = (inv: InvoiceRow) => {
    const same =
      inv.kind === "charge" &&
      inv.customerId === input.customerId &&
      inv.total === input.amount &&
      inv.description === input.description &&
      canonical(inv.metadata ?? null) === canonical(input.metadata ?? null);
    if (!same) throw new NummoError("idempotency_conflict", `idempotencyKey ${input.idempotencyKey} was used for a different charge`, { chargeId: inv.id });
    return inv;
  };
  const id = await inCustomerTx(
    db,
    scope,
    input.customerId,
    async (ctx) => {
      const [prior] = await ctx.tx.select().from(invoices).where(byKey(scope, input.idempotencyKey));
      if (prior) return replay(prior).id;

      const row = await autopaySubscription(ctx);
      const refuse = (reason: string, message: string) => new NummoError("autopay_not_available", message, { reason });
      if (!row) throw refuse("not_signed", `customer ${input.customerId} has not signed an autopay plan; attach one and send them to its checkout`);
      const { sub, pv } = row;
      if (sub.status === "past_due") {
        throw refuse("past_due", "the last charge failed and is being retried; void it, or wait until it is paid, before adding another");
      }
      if (inFinalCollection(sub, ctx.now)) throw refuse("ending", "this customer's autopay is about to end, so a new charge could not be collected");

      const u = await autopayUsage(ctx.tx, sub, pv, ctx.now);
      if (input.amount > u.remaining) {
        throw new NummoError(
          "ceiling_exceeded",
          `${formatBaseUnits(input.amount)} USDC is more than the ${formatBaseUnits(u.remaining)} USDC left of the ${formatBaseUnits(u.cap)} USDC this customer signed for this period`,
          {
            remaining: formatBaseUnits(u.remaining),
            cap: formatBaseUnits(u.cap),
            used: formatBaseUnits(u.used),
            queued: formatBaseUnits(u.queued),
            resetsAt: u.resetsAt.toISOString(),
          },
        );
      }

      const chargeId = newId("ch");
      const [made] = await ctx.tx
        .insert(invoices)
        .values({
          id: chargeId,
          ...scope,
          customerId: input.customerId,
          subscriptionId: sub.id,
          kind: "charge",
          periodStart: u.periodStart,
          total: input.amount,
          description: input.description,
          metadata: input.metadata ?? null,
          idempotencyKey: input.idempotencyKey,
          createdAt: ctx.now,
        })
        .onConflictDoNothing()
        .returning();
      if (!made) {
        // The same key, for another customer, at the same moment: their lock is not ours.
        const [other] = await ctx.tx.select().from(invoices).where(byKey(scope, input.idempotencyKey));
        return replay(other!).id;
      }
      await ctx.tx.insert(invoiceLines).values({ id: newId("il"), invoiceId: chargeId, kind: "charge", amount: input.amount });
      await emit(ctx.tx, scope, "invoice.finalized", {
        invoiceId: chargeId,
        chargeId,
        subscriptionId: sub.id,
        customerId: input.customerId,
        kind: "charge",
        periodStart: u.periodStart.toISOString(),
        total: formatBaseUnits(input.amount),
      });
      return chargeId;
    },
    { create: false },
  );
  return getCharge(db, scope, id);
}

async function present(db: DbOrTx, rows: InvoiceRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [attempts, pays, subs] = await Promise.all([
    db.select().from(settlementAttempts).where(inArray(settlementAttempts.invoiceId, ids)).orderBy(desc(settlementAttempts.attempt)),
    db.select().from(payments).where(inArray(payments.invoiceId, ids)),
    db.select().from(subscriptions).where(inArray(subscriptions.id, rows.flatMap((r) => r.subscriptionId ?? []))),
  ]);
  return rows.map((r) => {
    const mine = attempts.filter((a) => a.invoiceId === r.id);
    const failed: AttemptRow | undefined = mine.find((a) => a.status === "failed");
    const sub = subs.find((s) => s.id === r.subscriptionId);
    const status = chargeStatus(r, mine);
    const waiting = status === "retrying";
    return {
      id: r.id,
      customerId: r.customerId,
      subscriptionId: r.subscriptionId!,
      amount: formatBaseUnits(r.total),
      description: r.description ?? "",
      metadata: (r.metadata ?? null) as Record<string, unknown> | null,
      idempotencyKey: r.idempotencyKey,
      status,
      createdAt: r.createdAt.toISOString(),
      paidAt: r.paidAt?.toISOString() ?? null,
      /** The last failed attempt, while the charge is not paid. */
      failure:
        failed && r.status !== "paid"
          ? { reason: failed.errorKind, message: failed.error, nextRetryAt: waiting ? ((sub?.nextRetryAt ?? sub?.pullRetryAt)?.toISOString() ?? null) : null }
          : null,
      payment:
        pays
          .filter((p) => p.invoiceId === r.id && p.status !== "reverted")
          .map((p) => ({ signature: p.signature, amount: formatBaseUnits(p.amount), status: p.status, createdAt: p.createdAt.toISOString() }))[0] ?? null,
    };
  });
}

/**
 * queued: waiting for the worker. processing: a transaction is in flight.
 * retrying: the last attempt failed and another will follow. failed: given up,
 * because the retries ran out or the autopay ended first.
 */
export type ChargeStatus = "queued" | "processing" | "retrying" | "succeeded" | "failed" | "voided";
export const CHARGE_STATUSES = ["queued", "processing", "retrying", "succeeded", "failed", "voided"] as const satisfies readonly ChargeStatus[];

function chargeStatus(r: InvoiceRow, attempts: AttemptRow[]): ChargeStatus {
  if (r.status === "paid") return "succeeded";
  if (r.status === "void") return "voided";
  if (attempts.some((a) => a.status === "pending")) return "processing";
  if (r.status === "uncollectible") return "failed";
  return attempts.some((a) => a.status === "failed") ? "retrying" : "queued";
}

export type Charge = Awaited<ReturnType<typeof present>>[number];

/** GET /v1/charges/:id */
export async function getCharge(db: Db, scope: Scope, id: string): Promise<Charge> {
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.orgId, scope.orgId), eq(invoices.env, scope.env), eq(invoices.kind, "charge")));
  if (!row) throw new NummoError("not_found", `charge ${id} not found`);
  return (await present(db, [row]))[0]!;
}

/** The invoice states behind each charge status; the attempts tell the open ones apart. */
const statusFilter = (status: ChargeStatus) => {
  const attempt = (s: "pending" | "failed") => sql`exists (select 1 from settlement_attempts a where a.invoice_id = ${invoices.id} and a.status = ${s})`;
  switch (status) {
    case "succeeded":
      return eq(invoices.status, "paid");
    case "voided":
      return eq(invoices.status, "void");
    case "failed":
      return and(eq(invoices.status, "uncollectible"), sql`not ${attempt("pending")}`);
    case "processing":
      return and(inArray(invoices.status, ["open", "uncollectible"]), attempt("pending"));
    case "retrying":
      return and(eq(invoices.status, "open"), attempt("failed"), sql`not ${attempt("pending")}`);
    case "queued":
      return and(eq(invoices.status, "open"), sql`not ${attempt("failed")}`, sql`not ${attempt("pending")}`);
  }
};

/** GET /v1/charges: newest first. */
export async function listCharges(db: Db, scope: Scope, q: { customerId?: string; status?: ChargeStatus; limit?: number; cursor?: string } = {}) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 200);
  const mine = and(eq(invoices.orgId, scope.orgId), eq(invoices.env, scope.env), eq(invoices.kind, "charge"));
  if (q.cursor !== undefined) {
    const [at] = await db.select({ id: invoices.id }).from(invoices).where(and(mine, eq(invoices.id, q.cursor)));
    if (!at) throw new NummoError("invalid_request", "cursor: not a charge");
  }
  const rows = await db
    .select()
    .from(invoices)
    .where(
      and(
        mine,
        q.customerId === undefined ? undefined : eq(invoices.customerId, q.customerId),
        q.status === undefined ? undefined : statusFilter(q.status),
        q.cursor === undefined ? undefined : sql`(${invoices.createdAt}, ${invoices.id}) < (select c.created_at, c.id from invoices c where c.id = ${q.cursor})`,
      ),
    )
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return { charges: await present(db, page), nextCursor: rows.length > limit ? page.at(-1)!.id : null };
}

/**
 * POST /v1/charges/:id/void: drop a charge that has not been collected. Refused
 * while a transaction for it is in flight, because that may still land.
 */
export async function voidCharge(db: Db, scope: Scope, id: string): Promise<Charge> {
  const charge = await getCharge(db, scope, id);
  await inCustomerTx(
    db,
    scope,
    charge.customerId,
    async (ctx) => {
      const [inv] = await ctx.tx.select().from(invoices).where(eq(invoices.id, id)).for("update");
      if (!inv || inv.status === "void") return;
      const attempts = await ctx.tx.select().from(settlementAttempts).where(eq(settlementAttempts.invoiceId, id));
      const status = chargeStatus(inv, attempts);
      if (status === "processing") throw new NummoError("charge_not_voidable", "a payment for this charge is being confirmed; try again in a minute", { status });
      if (inv.status !== "open") throw new NummoError("charge_not_voidable", `this charge has already ${status === "succeeded" ? "been paid" : "failed"}`, { status });
      await ctx.tx.update(invoices).set({ status: "void" }).where(eq(invoices.id, id));
      if (attempts.some((a) => a.status === "failed")) await clearPastDue(ctx.tx, inv.subscriptionId!);
    },
    { create: false },
  );
  return getCharge(db, scope, id);
}

/** The charge that failed is gone, so nothing is overdue: later ones are tried on their own merits. */
async function clearPastDue(tx: Tx, subscriptionId: string) {
  await tx
    .update(subscriptions)
    .set({
      status: sql`case when ${subscriptions.cancelAt} is null then 'active' else 'canceling' end::subscription_status`,
      pastDueSince: null,
      retryCount: 0,
      nextRetryAt: null,
    })
    .where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.status, "past_due")));
}

/**
 * GET /v1/customers/:id/autopay, without the wallet's balance: the settlement
 * package adds that, because it needs the chain. Null when nothing is signed.
 */
export async function getAutopay(db: Db, scope: Scope, customerId: string) {
  return inCustomerTx(
    db,
    scope,
    customerId,
    async (ctx) => {
      const row = await autopaySubscription(ctx);
      if (!row) return null;
      const { sub, pv } = row;
      const u = await autopayUsage(ctx.tx, sub, pv, ctx.now);
      return {
        subscriptionId: sub.id,
        planId: pv.planId,
        version: pv.version,
        status: sub.status as "active" | "past_due" | "canceling",
        cap: u.cap,
        used: u.used,
        queued: u.queued,
        remaining: u.remaining,
        periodHours: pv.periodHours!,
        period: describePeriod(pv.periodHours!),
        periodStart: u.periodStart.toISOString(),
        resetsAt: u.resetsAt.toISOString(),
        endsAt: sub.cancelAt?.toISOString() ?? null,
        wallet: sub.wallet!,
      };
    },
    { create: false },
  );
}
