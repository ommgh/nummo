/**
 * Customers and their deletion, manual grants, and customer reads. Attaching plans is in billing.ts.
 */

import { and, desc, eq, gt, gte, ilike, inArray, isNotNull, lte, or, type SQL, sql } from "drizzle-orm";
import { describePeriod, formatBaseUnits, formatQty, isActive, periodAt, poolBalance, qty } from "@usenummo/core";
import { isAutopay } from "./charges.ts";
import type { Db, DbOrTx, Scope } from "./client.ts";
import { NummoError } from "./errors.ts";
import { newId } from "./ids.ts";
import {
  checkoutSessions,
  customers,
  customerWallets,
  grants,
  invoiceLines,
  invoices,
  ledgerEntries,
  locks,
  outbox,
  paymentIntents,
  payments,
  plans,
  planVersions,
  portalSessions,
  settlementAttempts,
  spendKeys,
  subscriptions,
  usageEvents,
} from "./schema.ts";
import { ensureCustomer, inCustomerTx, LIVE_STATUSES, releaseLock } from "./snapshot.ts";

const clamp = (limit: number, max: number) => Math.min(Math.max(limit, 1), max);

export type CustomerInput = { id: string; name?: string | null; email?: string | null };

/** PUT /v1/customers/:id. A new customer starts on the default plan. */
export async function upsertCustomer(db: Db, scope: Scope, input: CustomerInput) {
  await db.transaction(async (tx) => {
    const created = await ensureCustomer(tx, scope, input.id, input);
    if (!created && (input.name !== undefined || input.email !== undefined)) {
      await tx
        .update(customers)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
        })
        .where(and(eq(customers.orgId, scope.orgId), eq(customers.env, scope.env), eq(customers.id, input.id)));
    }
  });
  return getCustomer(db, scope, input.id);
}

/** GET /v1/customers/:id: subscriptions and balances, each with a per-grant breakdown (doc 04). */
export async function getCustomer(db: Db, scope: Scope, customerId: string) {
  return inCustomerTx(
    db,
    scope,
    customerId,
    async (ctx) => {
      const [c] = await ctx.tx
        .select()
        .from(customers)
        .where(and(eq(customers.orgId, scope.orgId), eq(customers.env, scope.env), eq(customers.id, customerId)));
      const subs = await ctx.tx
        .select({ sub: subscriptions, pv: planVersions, plan: plans })
        .from(subscriptions)
        .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
        .innerJoin(plans, and(eq(plans.orgId, planVersions.orgId), eq(plans.env, planVersions.env), eq(plans.id, planVersions.planId)))
        .where(and(eq(subscriptions.orgId, scope.orgId), eq(subscriptions.env, scope.env), eq(subscriptions.customerId, customerId)))
        .orderBy(desc(subscriptions.createdAt), desc(subscriptions.id));

      const scheduledIds = subs.map((r) => r.sub.scheduledPlanVersionId).filter((x): x is string => x !== null);
      const scheduled = scheduledIds.length ? await ctx.tx.select().from(planVersions).where(inArray(planVersions.id, scheduledIds)) : [];
      const pendingCheckouts = await ctx.tx
        .select({ s: checkoutSessions, pv: planVersions })
        .from(checkoutSessions)
        .leftJoin(planVersions, eq(planVersions.id, checkoutSessions.planVersionId))
        .where(
          and(
            eq(checkoutSessions.orgId, scope.orgId),
            eq(checkoutSessions.env, scope.env),
            eq(checkoutSessions.customerId, customerId),
            inArray(checkoutSessions.status, ["open", "submitted"]),
            gt(checkoutSessions.expiresAt, ctx.now),
          ),
        )
        .orderBy(desc(checkoutSessions.createdAt));

      const featureIds = [...new Set(ctx.snapshot.grants.map((g) => g.featureId))].sort();
      const balances = featureIds.map((featureId) => {
        const gs = ctx.snapshot.grants.filter((g) => g.featureId === featureId && isActive(g, ctx.now));
        const balance = poolBalance({ featureId, rate: 1n, grants: gs, overage: null }, ctx.now);
        return {
          featureId,
          balance: formatQty(balance),
          granted: formatQty(gs.reduce((s, g) => s + g.amount, 0n)),
          breakdown: gs.map((g) => ({
            grantId: g.id,
            source: g.source,
            amount: formatQty(g.amount),
            remaining: formatQty(g.remaining),
            expiresAt: g.expiresAt?.toISOString() ?? null,
            subscriptionId: g.subscriptionId ?? null,
          })),
        };
      });

      return {
        id: c!.id,
        name: c!.name,
        email: c!.email,
        createdAt: c!.createdAt.toISOString(),
        subscriptions: subs.map(({ sub, pv, plan }) => {
          const period = pv.periodHours ? periodAt(sub.periodAnchor, pv.periodHours, ctx.now) : null;
          return {
            id: sub.id,
            planId: pv.planId,
            planName: plan.name,
            version: pv.version,
            status: sub.status,
            price: pv.periodHours ? { amount: formatBaseUnits(pv.baseAmount), periodHours: pv.periodHours, period: describePeriod(pv.periodHours) } : null,
            ceiling: pv.ceilingAmount !== null ? formatBaseUnits(pv.ceilingAmount) : null,
            /** The plan has a cap and no price: amounts are collected with POST /v1/charges. */
            autopay: isAutopay(pv),
            /** When its trial ends or ended. Null without one. */
            trialEndsAt: sub.trialEndsAt?.toISOString() ?? null,
            currentPeriodStart: period?.start.toISOString() ?? null,
            currentPeriodEnd: period?.end.toISOString() ?? null,
            cancelAtPeriodEnd: sub.cancelAt !== null,
            cancelAt: sub.cancelAt?.toISOString() ?? null,
            wallet: sub.wallet,
            subscriptionAddress: sub.subscriptionPda,
            pastDueSince: sub.pastDueSince?.toISOString() ?? null,
            nextRetryAt: sub.nextRetryAt?.toISOString() ?? null,
            endedReason: sub.endedReason,
            /** Set when an immediate plan change replaced it: no entitlements, ends with its on-chain period. */
            replacedBy: sub.replacedBy,
            scheduledChange: (() => {
              const t = scheduled.find((x) => x.id === sub.scheduledPlanVersionId);
              return t && sub.scheduledAt ? { planId: t.planId, version: t.version, name: t.name, effectiveAt: sub.scheduledAt.toISOString() } : null;
            })(),
            createdAt: sub.createdAt.toISOString(),
            endedAt: sub.endedAt?.toISOString() ?? null,
          };
        }),
        /** Checkouts waiting for the customer: a new plan, an upgrade, a scheduled downgrade's new plan, or a top-up. */
        pendingCheckouts: pendingCheckouts.map(({ s, pv }) => ({
          id: s.id,
          kind: s.kind,
          status: s.status,
          planId: pv?.planId ?? null,
          version: pv?.version ?? null,
          featureId: s.featureId,
          amount: formatBaseUnits(s.amount),
          expiresAt: s.expiresAt.toISOString(),
        })),
        balances,
        invoices: await listInvoices(ctx.tx, scope, customerId, 20),
      };
    },
    { create: false },
  );
}

/**
 * DELETE /v1/customers/:id: erase what identifies a customer, and keep what the
 * merchant's books need under a random id that nothing links back.
 *
 * Erased: the customer id everywhere it is stored, name, email, remembered
 * wallets, event properties, idempotency keys and lock ids (merchants put their
 * own ids in them), the description and metadata of charges, portal links,
 * return addresses and spend keys. Kept:
 * invoices, payments, subscriptions and usage quantities. A payment also keeps
 * its signature and wallet, which are public on the chain either way.
 *
 * Refused while money can still move: a paid subscription that has not ended, or
 * a payment in flight. The same id used again later is a new customer.
 */
export async function deleteCustomer(db: Db, scope: Scope, customerId: string) {
  const anonymizedId = newId("deleted");
  await inCustomerTx(
    db,
    scope,
    customerId,
    async ({ tx, now }) => {
      type CustomerTable = typeof subscriptions | typeof grants | typeof usageEvents | typeof locks | typeof checkoutSessions | typeof invoices | typeof payments | typeof portalSessions | typeof customerWallets | typeof spendKeys | typeof paymentIntents;
      const of = (t: CustomerTable) => and(eq(t.orgId, scope.orgId), eq(t.env, scope.env), eq(t.customerId, customerId));
      const blocked = (reason: string, message: string, details = {}) => new NummoError("customer_delete_blocked", message, { reason, ...details });

      const paid = await tx
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
        .where(and(of(subscriptions), inArray(subscriptions.status, [...LIVE_STATUSES]), isNotNull(planVersions.ceilingAmount)));
      if (paid.length) {
        throw blocked("paid_subscription", "this customer has a paid subscription; it must be cancelled and end before they can be deleted", { subscriptionIds: paid.map((p) => p.id) });
      }

      // Closing the open checkouts first settles the race with a customer signing one: it is either
      // closed here, and the submit is refused, or already submitted, and we stop below.
      await tx.update(checkoutSessions).set({ status: "expired" }).where(and(of(checkoutSessions), eq(checkoutSessions.status, "open")));
      const [submitted] = await tx.select({ id: checkoutSessions.id }).from(checkoutSessions).where(and(of(checkoutSessions), eq(checkoutSessions.status, "submitted"))).limit(1);
      const [attempt] = await tx
        .select({ id: settlementAttempts.id })
        .from(settlementAttempts)
        .where(
          and(
            eq(settlementAttempts.status, "pending"),
            or(
              inArray(settlementAttempts.subscriptionId, tx.select({ id: subscriptions.id }).from(subscriptions).where(of(subscriptions))),
              inArray(settlementAttempts.invoiceId, tx.select({ id: invoices.id }).from(invoices).where(of(invoices))),
            ),
          ),
        )
        .limit(1);
      const [intent] = await tx.select({ id: paymentIntents.id }).from(paymentIntents).where(and(of(paymentIntents), inArray(paymentIntents.status, ["pending", "settled"]))).limit(1);
      if (submitted || attempt || intent) throw blocked("payment_in_flight", "a payment from this customer is still being confirmed; try again in a few minutes");

      for (const l of await tx.select().from(locks).where(and(of(locks), eq(locks.status, "held")))) await releaseLock(tx, scope, l, "released", now);
      await tx.delete(locks).where(of(locks));
      await tx.delete(portalSessions).where(of(portalSessions));
      await tx.delete(customerWallets).where(of(customerWallets));
      await tx.delete(spendKeys).where(of(spendKeys));

      await tx
        .update(subscriptions)
        .set({ status: "ended", endedAt: now, endedReason: "customer_deleted" })
        .where(and(of(subscriptions), inArray(subscriptions.status, [...LIVE_STATUSES, "pending"])));

      const renamed = { customerId: anonymizedId };
      const relabel = (json: SQL | typeof usageEvents.result | typeof outbox.payload) => sql`jsonb_set(${json}, '{customerId}', to_jsonb(${anonymizedId}::text))`;
      // By grant: ledger entries have no index on the customer.
      await tx
        .update(ledgerEntries)
        .set({ ...renamed, lockId: null })
        .where(inArray(ledgerEntries.grantId, tx.select({ id: grants.id }).from(grants).where(of(grants))));
      await tx.update(grants).set(renamed).where(of(grants));
      await tx.update(usageEvents).set({ ...renamed, properties: null, idempotencyKey: null, result: relabel(usageEvents.result) }).where(of(usageEvents));
      await tx.update(checkoutSessions).set({ ...renamed, successUrl: null }).where(of(checkoutSessions));
      await tx.update(paymentIntents).set({ ...renamed, details: null }).where(of(paymentIntents));
      await tx.update(payments).set(renamed).where(of(payments));
      await tx.update(invoices).set({ ...renamed, description: null, metadata: null, idempotencyKey: null }).where(of(invoices));
      await tx.update(subscriptions).set(renamed).where(of(subscriptions));
      await tx
        .update(outbox)
        .set({ payload: relabel(outbox.payload) })
        .where(and(eq(outbox.orgId, scope.orgId), eq(outbox.env, scope.env), sql`${outbox.payload}->>'customerId' = ${customerId}`));
      // Last: settlement looks the customer up by the id on a payment, so the row stays, renamed.
      await tx
        .update(customers)
        .set({ id: anonymizedId, name: null, email: null })
        .where(and(eq(customers.orgId, scope.orgId), eq(customers.env, scope.env), eq(customers.id, customerId)));
    },
    { create: false },
  );
  return { id: customerId, deleted: true as const, anonymizedId };
}

/** GET /v1/customers: newest first, with their live plans. */
export async function listCustomers(db: Db, scope: Scope, q: { search?: string; limit?: number; offset?: number } = {}) {
  const limit = clamp(q.limit ?? 50, 200);
  const where = and(
    eq(customers.orgId, scope.orgId),
    eq(customers.env, scope.env),
    q.search ? or(ilike(customers.id, `%${q.search}%`), ilike(customers.name, `%${q.search}%`), ilike(customers.email, `%${q.search}%`)) : undefined,
  );
  const rows = await db.select().from(customers).where(where).orderBy(desc(customers.createdAt), desc(customers.id)).limit(limit).offset(q.offset ?? 0);
  const [{ total }] = (await db.select({ total: sql<number>`count(*)::int` }).from(customers).where(where)) as [{ total: number }];
  const ids = rows.map((r) => r.id);
  const subs = ids.length
    ? await db
        .select({ customerId: subscriptions.customerId, planId: planVersions.planId, version: planVersions.version, name: planVersions.name, status: subscriptions.status, paid: sql<boolean>`${planVersions.ceilingAmount} is not null` })
        .from(subscriptions)
        .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
        .where(
          and(
            eq(subscriptions.orgId, scope.orgId),
            eq(subscriptions.env, scope.env),
            inArray(subscriptions.customerId, ids),
            inArray(subscriptions.status, [...LIVE_STATUSES]),
            sql`${subscriptions.replacedBy} is null`,
          ),
        )
    : [];
  return {
    total,
    customers: rows.map((c) => ({
      id: c.id,
      name: c.name,
      email: c.email,
      createdAt: c.createdAt.toISOString(),
      plans: subs.filter((s) => s.customerId === c.id).map(({ customerId: _, ...s }) => s),
    })),
  };
}

/**
 * One page of rows: `limit + 1` were asked for, so an extra one means there is
 * more. The cursor is the id of the last row shown; the next page is what sorts
 * after that row, so rows added meanwhile do not shift it the way an offset would.
 */
function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const page = rows.slice(0, limit);
  return { page, nextCursor: rows.length > limit ? page[page.length - 1]!.id : null };
}

const badCursor = () => new NummoError("invalid_request", "cursor must be the nextCursor of an earlier page");

/** The invoices of a customer, newest first: the `invoices` field of a customer read. */
export async function listInvoices(tx: DbOrTx, scope: Scope, customerId: string, limit = 50) {
  return (await listInvoicesPage(tx, scope, customerId, { limit })).invoices;
}

/** GET /v1/customers/:id/invoices */
export async function listInvoicesPage(tx: DbOrTx, scope: Scope, customerId: string, q: { limit?: number; cursor?: string } = {}) {
  const limit = clamp(q.limit ?? 100, 200);
  const mine = and(eq(invoices.orgId, scope.orgId), eq(invoices.env, scope.env), eq(invoices.customerId, customerId));
  if (q.cursor !== undefined) {
    const [at] = await tx.select({ id: invoices.id }).from(invoices).where(and(mine, eq(invoices.id, q.cursor)));
    if (!at) throw badCursor();
  }
  const found = await tx
    .select()
    .from(invoices)
    .where(and(mine, q.cursor === undefined ? undefined : sql`(${invoices.createdAt}, ${invoices.id}) < (select c.created_at, c.id from invoices c where c.id = ${q.cursor})`))
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(limit + 1);
  const { page: rows, nextCursor } = pageOf(found, limit);
  return { invoices: await withLines(tx, rows), nextCursor };
}

async function withLines(tx: DbOrTx, rows: (typeof invoices.$inferSelect)[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [lines, pays] = await Promise.all([
    tx.select().from(invoiceLines).where(inArray(invoiceLines.invoiceId, ids)),
    tx.select().from(payments).where(inArray(payments.invoiceId, ids)),
  ]);
  return rows.map((r) => ({
    id: r.id,
    subscriptionId: r.subscriptionId,
    kind: r.kind,
    status: r.status,
    periodStart: r.periodStart.toISOString(),
    total: formatBaseUnits(r.total),
    amountPaid: formatBaseUnits(r.amountPaid),
    createdAt: r.createdAt.toISOString(),
    paidAt: r.paidAt?.toISOString() ?? null,
    lines: lines
      .filter((l) => l.invoiceId === r.id)
      .map((l) => ({
        kind: l.kind,
        featureId: l.featureId,
        quantity: l.quantity === null ? null : formatQty(qty(l.quantity)),
        amount: formatBaseUnits(l.amount),
      })),
    payments: pays
      .filter((p) => p.invoiceId === r.id)
      .map((p) => ({ signature: p.signature, amount: formatBaseUnits(p.amount), status: p.status, createdAt: p.createdAt.toISOString() })),
  }));
}

export type GrantInput = {
  customerId: string;
  featureId: string;
  amount: string;
  source?: "manual" | "reward" | "topup";
  expiresAt?: Date | null;
};

/** POST /v1/balances: give a customer an amount of a feature by hand. */
export async function grantBalance(db: Db, scope: Scope, input: GrantInput) {
  let amount: bigint;
  try {
    amount = qty(input.amount);
  } catch {
    throw new NummoError("invalid_request", "amount must be a decimal string with up to 9 places");
  }
  if (amount <= 0n) throw new NummoError("invalid_request", "amount must be positive");
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    const f = ctx.catalog.features.get(input.featureId);
    if (!f) throw new NummoError("feature_not_found", `feature ${input.featureId} not found`);
    if (f.type === "boolean") throw new NummoError("invalid_request", "boolean features have no balance");
    const id = newId("grt");
    await ctx.tx.insert(grants).values({
      id,
      ...scope,
      customerId: input.customerId,
      featureId: f.id,
      source: input.source ?? "manual",
      amount: formatQty(amount),
      remaining: formatQty(amount),
      resetHours: null,
      expiresAt: input.expiresAt ?? null,
      createdAt: ctx.now,
    });
    return { grantId: id, featureId: f.id, amount: formatQty(amount), expiresAt: input.expiresAt?.toISOString() ?? null };
  });
}

export type EventQuery = { customerId?: string; featureId?: string; from?: Date; to?: Date; limit?: number; cursor?: string };

export async function listEvents(db: Db, scope: Scope, q: EventQuery) {
  return (await listEventsPage(db, scope, q)).events;
}

/** GET /v1/events */
export async function listEventsPage(db: Db, scope: Scope, q: EventQuery) {
  const limit = clamp(q.limit ?? 100, 1000);
  const inScope = and(eq(usageEvents.orgId, scope.orgId), eq(usageEvents.env, scope.env));
  if (q.cursor !== undefined) {
    const [at] = await db.select({ id: usageEvents.id }).from(usageEvents).where(and(inScope, eq(usageEvents.id, q.cursor)));
    if (!at) throw badCursor();
  }
  const found = await db
    .select()
    .from(usageEvents)
    .where(
      and(
        inScope,
        q.customerId ? eq(usageEvents.customerId, q.customerId) : undefined,
        q.featureId ? eq(usageEvents.featureId, q.featureId) : undefined,
        q.from ? gte(usageEvents.occurredAt, q.from) : undefined,
        q.to ? lte(usageEvents.occurredAt, q.to) : undefined,
        q.cursor === undefined ? undefined : sql`(${usageEvents.occurredAt}, ${usageEvents.id}) < (select c.occurred_at, c.id from usage_events c where c.id = ${q.cursor})`,
      ),
    )
    .orderBy(desc(usageEvents.occurredAt), desc(usageEvents.id))
    .limit(limit + 1);
  const { page, nextCursor } = pageOf(found, limit);
  const events = page.map((r) => ({
    id: r.id,
    customerId: r.customerId,
    featureId: r.featureId,
    value: formatQty(qty(r.value)),
    properties: r.properties,
    idempotencyKey: r.idempotencyKey,
    occurredAt: r.occurredAt.toISOString(),
  }));
  return { events, nextCursor };
}
