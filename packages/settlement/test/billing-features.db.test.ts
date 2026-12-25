/**
 * Autopay charges, discount codes and trials, against a real Postgres and the
 * in-memory FakeChain. Every period is 10 hours.
 *
 *   basic 5 USDC (ceiling 5) · pro 20 USDC with a 3h trial and overage at 0.01
 *   capped at 5 (ceiling 25) · max 40 USDC (ceiling 40)
 *   tab autopay, cap 100 · bigtab autopay, cap 200
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { type ConfigInput, defineConfig, feature, plan, toDocument, usdc } from "@usenummo/config";
import { formatBaseUnits, HOUR_MS } from "@usenummo/core";
import {
  applyConfig,
  attach,
  check,
  clock,
  createCharge,
  createOrg,
  getAutopay,
  getCharge,
  getConfig,
  getCustomer,
  listCharges,
  preview,
  schema,
  setCheckoutDiscount,
  track,
  voidCharge,
  type Db,
  type Scope,
} from "@usenummo/db";
import type { Chain } from "@usenummo/solana";
import { FakeChain } from "@usenummo/solana/testing";
import {
  createPortalSession,
  finalizePayments,
  getAutopayStatus,
  getCheckout,
  getPortal,
  planIdSeed,
  prepareCheckoutTransaction,
  reconcileAll,
  registerPublishedPlan,
  resolveSubmittedCheckouts,
  type SettlementSettings,
  settleAll,
  submitCheckout,
  verify,
} from "../src/index.ts";
import { closeTestDb, ledgerDrift, testDb } from "../../db/test/helpers.ts";

const { checkoutSessions, discountRedemptions, invoiceLines, invoices, outbox, payments, settlementAttempts, subscriptions, webhookEndpoints } = schema;
const MIN = 60_000;
const HOURS = 10;
const MERCHANT = "merchant_wallet";

const config: ConfigInput = defineConfig({
  features: [
    feature({ id: "message", type: "metered" }),
    feature({ id: "credits", type: "credit_system", rates: [{ feature: "message", credits: 1 }] }),
  ],
  plans: [
    plan({ id: "free", version: 1, name: "Free", default: true, items: [{ feature: "credits", included: 10, reset: "30d" }] }),
    plan({ id: "basic", version: 1, name: "Basic", price: { amount: usdc("5"), period: "10h" }, items: [{ feature: "credits", included: 50, reset: "period" }] }),
    plan({
      id: "pro",
      version: 1,
      name: "Pro",
      price: { amount: usdc("20"), period: "10h" },
      trial: "3h",
      items: [{ feature: "credits", included: 100, reset: "period", overage: { price: usdc("0.01"), per: 1, cap: usdc("5") } }],
    }),
    plan({ id: "max", version: 1, name: "Max", price: { amount: usdc("40"), period: "10h" }, items: [{ feature: "credits", included: 500, reset: "period" }] }),
    plan({ id: "tab", version: 1, name: "Tab", autopay: { cap: usdc("100"), period: "10h" } }),
    plan({ id: "bigtab", version: 1, name: "Big tab", autopay: { cap: usdc("200"), period: "10h" } }),
  ],
  discounts: [
    { code: "launch20", percentOff: 20, periods: 2 },
    { code: "THIRD", percentOff: "33.333333", periods: "forever" },
    { code: "ONLY3", amountOff: usdc("10"), periods: 1, plans: ["max"], maxRedemptions: 3 },
    { code: "FREEBIE", percentOff: 100, periods: 1 },
    { code: "OLD", percentOff: 10, periods: 1, expiresAt: "2020-01-01" },
  ],
});
const CEILINGS = { basic: "5", pro: "25", max: "40", tab: "100", bigtab: "200" };

const settings: SettlementSettings = {
  threshold: usdc("1"),
  retrySchedule: [60_000, 120_000, 180_000],
  boundaryMarginMs: 30_000,
  closeWindowMs: (p) => p / 10,
  confirmWaitMs: 0,
  pollMs: 0,
  publicUrl: "http://nummo.test",
};

let db: Db;
let chain: FakeChain;
const realNow = clock.now;

beforeEach(async () => {
  db = await testDb();
  await db.update(subscriptions).set({ status: "ended" }).where(ne(subscriptions.status, "ended"));
  await db.update(checkoutSessions).set({ status: "expired" }).where(inArray(checkoutSessions.status, ["open", "submitted"]));
  await db.update(payments).set({ status: "finalized" }).where(eq(payments.status, "confirmed"));
  await db.update(settlementAttempts).set({ status: "expired" }).where(eq(settlementAttempts.status, "pending"));
  await db.update(webhookEndpoints).set({ disabledAt: new Date() }).where(sql`disabled_at is null`);
  chain = new FakeChain({ now: new Date(Math.floor(Date.now() / 1000) * 1000) });
  clock.now = () => chain.now();
});
afterEach(() => {
  clock.now = realNow;
});
afterAll(closeTestDb);

function wrap(over: Partial<Record<keyof Chain, unknown>>): Chain {
  return new Proxy(chain, {
    get: (t, k) => {
      if (k in over) return over[k as keyof Chain];
      const v = (t as unknown as Record<PropertyKey, unknown>)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as unknown as Chain;
}

async function world(over: Partial<ConfigInput> = {}) {
  const scope: Scope = { orgId: await createOrg(db, "features"), env: "test" };
  await applyConfig(db, scope, toDocument({ ...config, ...over }));
  for (const [id, amount] of Object.entries(CEILINGS)) {
    const p = chain.createPlan({ owner: MERCHANT, planId: planIdSeed(scope, id, 1), amount: usdc(amount), periodHours: HOURS });
    await registerPublishedPlan(db, chain, scope, id, 1, p.address);
  }
  const chains = { test: chain as Chain };
  const start = async (customerId: string, planId: string, discountCode?: string) => {
    const a = await attach(db, scope, { customerId, planId, discountCode }, { publicUrl: settings.publicUrl });
    return { sessionId: a.checkoutUrl!.split("/").pop()!, id: a.subscriptionId!, attached: a };
  };
  const prepare = (sessionId: string, wallet: string) => prepareCheckoutTransaction(db, chains, sessionId, wallet, chain.now());
  const pay = async (sessionId: string, wallet: string) => submitCheckout(db, chains, settings, sessionId, chain.walletSign((await prepare(sessionId, wallet)).transaction, wallet));
  const subscribe = async (customerId: string, planId: string, opts: { wallet?: string; code?: string } = {}) => {
    const wallet = opts.wallet ?? chain.wallet(usdc("500"));
    const s = await start(customerId, planId, opts.code);
    return { ...s, wallet, done: await pay(s.sessionId, wallet) };
  };
  const tick = (c: Chain = chain, o: Partial<SettlementSettings> = {}) => settleAll(db, { test: c }, { ...settings, ...o });
  const charge = (customerId: string, amount: string, idempotencyKey: string, more: { description?: string; metadata?: Record<string, unknown> } = {}) =>
    createCharge(db, scope, { customerId, amount: usdc(amount), idempotencyKey, description: "March usage", ...more });
  const events = async (type?: string) =>
    (await db.select().from(outbox).where(and(eq(outbox.orgId, scope.orgId), type ? eq(outbox.eventType, type) : undefined)).orderBy(outbox.id)).map((e) => ({ type: e.eventType, ...(e.payload as Record<string, unknown>) }) as Record<string, unknown>);
  const consistent = async () => {
    expect((await verify(db, chain, scope, chain.now())).differences.filter((d) => d.severity === "drift")).toEqual([]);
    expect(await ledgerDrift(db, scope)).toEqual([]);
  };
  return { scope, chains, start, prepare, pay, subscribe, tick, charge, events, consistent };
}

const sub = async (id: string) => (await db.select().from(subscriptions).where(eq(subscriptions.id, id)))[0]!;
const invoicesOf = async (id: string) => db.select().from(invoices).where(eq(invoices.subscriptionId, id)).orderBy(invoices.createdAt);
const linesOf = async (invoiceId: string) =>
  Object.fromEntries((await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId))).map((l) => [l.kind, formatBaseUnits(l.amount)]));
const paidBy = (wallet: string) => chain.transfers.filter((t) => t.from === wallet).map((t) => formatBaseUnits(t.amount));
const redemptions = async (scope: Scope, code: string) =>
  (await db.select().from(discountRedemptions).where(and(eq(discountRedemptions.orgId, scope.orgId), eq(discountRedemptions.code, code)))).map((r) => r.status).sort();
/** Move to a point in a subscription's life, in hours from its first period's start. */
const at = async (id: string, hours: number, ms = 0) => chain.setNow(new Date((await sub(id)).periodAnchor.getTime() + hours * HOUR_MS + ms));

describe("autopay charges", () => {
  test("the customer signs once without paying, and charges are pulled from what they allowed", async () => {
    const w = await world();
    const s = await w.start("a", "tab");
    expect(await getCheckout(db, w.chains, s.sessionId, chain.now())).toMatchObject({ autopay: true, firstCharge: "0", trial: null, acceptsDiscount: false, onchain: { ceiling: "100", period: "every 10 hours" } });
    const wallet = chain.wallet(usdc("60"));
    expect(await w.pay(s.sessionId, wallet)).toMatchObject({ status: "completed" });
    expect(paidBy(wallet)).toEqual([]);
    expect(await invoicesOf(s.id)).toEqual([]);
    expect(await sub(s.id)).toMatchObject({ status: "active", wallet });

    const c = await w.charge("a", "12.5", "inv-1", { metadata: { order: "7" } });
    expect(c).toMatchObject({ customerId: "a", amount: "12.5", description: "March usage", metadata: { order: "7" }, status: "queued", payment: null, failure: null });
    expect(await getAutopayStatus(db, w.chains, w.scope, "a")).toMatchObject({
      autopay: { planId: "tab", status: "active", cap: "100", used: "0", queued: "12.5", remaining: "87.5", wallet: { address: wallet, balance: "60", coversQueued: true, coversRemaining: false } },
    });
    await w.tick();
    expect(await getCharge(db, w.scope, c.id)).toMatchObject({ status: "succeeded", payment: { amount: "12.5", signature: chain.transfers.at(-1)!.signature } });
    expect(await getAutopayStatus(db, w.chains, w.scope, "a")).toMatchObject({ autopay: { used: "12.5", queued: "0", remaining: "87.5", wallet: { balance: "47.5" } } });
    expect(await w.events("payment.succeeded")).toMatchObject([{ kind: "charge", chargeId: c.id, invoiceId: c.id, customerId: "a", amount: "12.5" }]);
    await w.consistent();

    // No renewal, no invoice, no charge when the period turns over; the allowance is whole again.
    await at(s.id, 10, MIN);
    await w.tick();
    expect(paidBy(wallet)).toEqual(["12.5"]);
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ used: 0n, remaining: usdc("100") });
    await w.consistent();
  });

  test("an amount above what is left is refused with what is left, counting charges still waiting", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.charge("a", "30", "1");
    await w.tick();
    await w.charge("a", "50", "2");
    await expect(w.charge("a", "20.000001", "3")).rejects.toMatchObject({ code: "ceiling_exceeded", status: 409, details: { remaining: "20", used: "30", queued: "50", cap: "100" } });
    await w.charge("a", "20", "3"); // the refusal did not use up the key
    await expect(w.charge("a", "0.000001", "4")).rejects.toMatchObject({ details: { remaining: "0" } });
    await w.tick();
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["30", "50", "20"]);
    await at(s.id, 10, MIN);
    await w.charge("a", "100", "4");
    await w.tick();
    expect(paidBy(s.wallet).at(-1)).toBe("100");
    await w.consistent();
  });

  test("charges made at the same moment cannot add up to more than was signed", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    const r = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => w.charge("a", "15", `k${i}`)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(6);
    for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "ceiling_exceeded", details: { remaining: "10" } });
    // Two workers at once, several times over.
    for (let i = 0; i < 8; i++) await Promise.all([w.tick(), w.tick()]);
    expect(paidBy(s.wallet)).toEqual(Array(6).fill("15"));
    await w.consistent();
  });

  test("a repeated key returns the first charge; a different charge under it is refused", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.subscribe("b", "tab");
    const made = await Promise.all(Array.from({ length: 6 }, () => w.charge("a", "15", "same", { metadata: { x: "1", y: "2" } })));
    expect(new Set(made.map((c) => c.id)).size).toBe(1);
    await w.tick();
    expect(await w.charge("a", "15", "same", { metadata: { y: "2", x: "1" } })).toMatchObject({ id: made[0]!.id, status: "succeeded" });
    const metadata = { x: "1", y: "2" };
    for (const [who, amount, more] of [["a", "16", { metadata }], ["a", "15", {}], ["a", "15", { description: "other", metadata }], ["b", "15", { metadata }]] as const) {
      await expect(w.charge(who, amount, "same", more)).rejects.toMatchObject({ code: "idempotency_conflict", status: 409 });
    }
    // The same key for two customers at once: one wins, whoever it is.
    const race = await Promise.allSettled([w.charge("a", "1", "race"), w.charge("b", "1", "race")]);
    expect(race.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(paidBy(s.wallet)).toEqual(["15"]);
  });

  test("a customer who signed nothing cannot be charged, and an unknown one is not created", async () => {
    const w = await world();
    await expect(w.charge("nobody", "1", "1")).rejects.toMatchObject({ code: "customer_not_found" });
    await w.subscribe("a", "basic");
    await w.start("a2", "tab"); // never signed
    for (const c of ["a", "a2"]) await expect(w.charge(c, "1", c)).rejects.toMatchObject({ code: "autopay_not_available", details: { reason: "not_signed" } });
    await expect(createCharge(db, w.scope, { customerId: "a", amount: 0n, description: "x", idempotencyKey: "z" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(await getAutopayStatus(db, w.chains, w.scope, "a")).toEqual({ customerId: "a", autopay: null });
  });

  test("a wallet that is short is retried on the schedule, and paid once it has the money", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab", { wallet: chain.wallet(usdc("5")) });
    const c = await w.charge("a", "8", "1");
    await w.tick();
    expect(await getCharge(db, w.scope, c.id)).toMatchObject({ status: "retrying", failure: { reason: "insufficient_funds", nextRetryAt: new Date(chain.now().getTime() + MIN).toISOString() } });
    expect(await w.events("payment.failed")).toMatchObject([{ kind: "charge", chargeId: c.id, reason: "insufficient_funds" }]);
    await expect(w.charge("a", "1", "2")).rejects.toMatchObject({ code: "autopay_not_available", details: { reason: "past_due" } });
    chain.balances.set(s.wallet, usdc("50"));
    await w.tick(); // not before its time
    expect(paidBy(s.wallet)).toEqual([]);
    chain.advance(MIN);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["8"]);
    expect((await sub(s.id)).status).toBe("active");
    await w.charge("a", "1", "2");
    await w.consistent();
  });

  test("when the retries run out the autopay ends and its charges have failed", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab", { wallet: chain.wallet(0n) });
    const c = await w.charge("a", "8", "1");
    for (let i = 0; i < 6; i++) {
      await w.tick();
      chain.advance(MIN);
    }
    expect(await sub(s.id)).toMatchObject({ status: "ended", endedReason: "payment_failed" });
    expect(await getCharge(db, w.scope, c.id)).toMatchObject({ status: "failed", failure: { nextRetryAt: null } });
    await expect(voidCharge(db, w.scope, c.id)).rejects.toMatchObject({ code: "charge_not_voidable" });
  });

  test("a waiting charge can be voided, one in flight or paid cannot", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab", { wallet: chain.wallet(usdc("20")) });
    const first = await w.charge("a", "60", "1");
    expect(await voidCharge(db, w.scope, first.id)).toMatchObject({ status: "voided" });
    expect(await voidCharge(db, w.scope, first.id)).toMatchObject({ status: "voided" });
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ queued: 0n, remaining: usdc("100") });

    const flying = await w.charge("a", "15", "2");
    chain.sendModes.push("pending");
    await w.tick();
    expect((await getCharge(db, w.scope, flying.id)).status).toBe("processing");
    await expect(voidCharge(db, w.scope, flying.id)).rejects.toMatchObject({ code: "charge_not_voidable", details: { status: "processing" } });
    chain.landPending();
    await w.tick();
    await expect(voidCharge(db, w.scope, flying.id)).rejects.toMatchObject({ code: "charge_not_voidable", details: { status: "succeeded" } });

    // Voiding the charge that failed settles what was overdue, so the smaller one behind it is tried at once.
    const large = await w.charge("a", "50", "3");
    const small = await w.charge("a", "3", "4");
    await w.tick();
    expect((await sub(s.id)).status).toBe("past_due");
    await voidCharge(db, w.scope, large.id);
    expect(await sub(s.id)).toMatchObject({ status: "active", nextRetryAt: null, pastDueSince: null });
    await w.tick();
    expect((await getCharge(db, w.scope, small.id)).status).toBe("succeeded");
    expect(paidBy(s.wallet)).toEqual(["15", "3"]);
    expect((await listCharges(db, w.scope, { customerId: "a", status: "voided" })).charges.map((c) => c.id)).toEqual([large.id, first.id]);
    expect((await listCharges(db, w.scope, { status: "succeeded" })).charges).toHaveLength(2);
    const page = await listCharges(db, w.scope, { limit: 3 });
    expect((await listCharges(db, w.scope, { limit: 3, cursor: page.nextCursor! })).charges).toHaveLength(1);
    await w.consistent();
  });

  test("a charge the merchant voids while its pull is being built is never sent", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    const c = await w.charge("a", "9", "1");
    const slow = wrap({
      preparePull: async (input: Parameters<Chain["preparePull"]>[0]) => {
        await voidCharge(db, w.scope, c.id);
        return chain.preparePull(input);
      },
    });
    await w.tick(slow);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual([]);
    expect((await getCharge(db, w.scope, c.id)).status).toBe("voided");
  });

  test("a send that times out is never sent twice", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    const landed = await w.charge("a", "10", "1");
    chain.sendModes.push("timeout_lands");
    for (let i = 0; i < 3; i++) await w.tick();
    const dropped = await w.charge("a", "11", "2");
    chain.sendModes.push("timeout_drops");
    await w.tick();
    await w.tick();
    expect((await getCharge(db, w.scope, dropped.id)).status).toBe("processing");
    chain.advance(3 * MIN); // its blockhash is gone, so it cannot land any more
    await w.tick();
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["10", "11"]);
    expect((await getCharge(db, w.scope, landed.id)).status).toBe("succeeded");
    await w.consistent();
  });

  test("a charge still waiting at a period boundary is collected in the new period and counts there", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.charge("a", "70", "1");
    await w.tick();
    const late = await w.charge("a", "30", "2");
    await at(s.id, 10, 5_000); // the worker was slow; the cluster's clock may not have passed the boundary
    expect((await w.tick()).pulls).toBe(0);
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ used: 0n, queued: usdc("30"), remaining: usdc("70") });
    await expect(w.charge("a", "71", "3")).rejects.toMatchObject({ details: { remaining: "70" } });
    chain.advance(MIN);
    await w.tick();
    expect((await getCharge(db, w.scope, late.id)).status).toBe("succeeded");
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ used: usdc("30"), remaining: usdc("70") });
    await w.consistent();
  });

  test("a pass that starts before the boundary and pulls after it stays within both periods", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.charge("a", "100", "1");
    await at(s.id, 10, -5_000);
    const slow = wrap({
      preparePull: async (input: Parameters<Chain["preparePull"]>[0]) => {
        chain.advance(2 * MIN);
        return chain.preparePull(input);
      },
    });
    await w.tick(slow);
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ used: usdc("100"), remaining: 0n });
    await w.consistent();
  });

  test("after a cancellation what is owed is still collected, and new charges stop just before the end", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.charge("a", "10", "1");
    chain.advance(1000);
    chain.cancel((await sub(s.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    await w.charge("a", "5", "2");
    await w.tick();
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["10", "5"]);
    await at(s.id, 10, -30_000);
    await expect(w.charge("a", "1", "3")).rejects.toMatchObject({ code: "autopay_not_available", details: { reason: "ending" } });
    await w.consistent();
    await at(s.id, 10, MIN);
    await w.tick();
    expect((await sub(s.id)).status).toBe("ended");
    await expect(w.charge("a", "1", "3")).rejects.toMatchObject({ details: { reason: "not_signed" } });
  });

  test("a larger allowance is signed at once, and charges made under the old one are still collected", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    await w.charge("a", "90", "1");
    const up = await w.start("a", "bigtab");
    expect(up.attached).toMatchObject({ status: "pending", proration: { credit: "0", dueNow: "0" } });
    await w.pay(up.sessionId, s.wallet);
    expect(await sub(s.id)).toMatchObject({ status: "canceling", replacedBy: up.id });
    await w.charge("a", "150", "2");
    await w.tick();
    expect(paidBy(s.wallet).sort()).toEqual(["150", "90"]);
    await w.consistent();
  });

  test("a payment that turns out not to exist is collected again", async () => {
    const w = await world();
    const s = await w.subscribe("a", "tab");
    const c = await w.charge("a", "10", "1");
    await w.tick();
    const signature = chain.transfers[0]!.signature;
    (chain as unknown as { txs: Map<string, { state: string; error?: unknown }> }).txs.set(signature, { state: "failed", error: { kind: "unknown", code: null, message: "rolled back" } });
    chain.transfers.length = 0;
    chain.subscriptions.get((await sub(s.id)).subscriptionPda!)!.amountPulledInPeriod = 0n;
    chain.advance(MIN);
    await finalizePayments(db, chain, "test");
    expect((await w.events("payment.failed")).at(-1)).toMatchObject({ kind: "charge", chargeId: c.id, reason: "reversed" });
    expect(await getAutopay(db, w.scope, "a")).toMatchObject({ used: 0n, queued: usdc("10") });
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["10"]);
    expect(await getCharge(db, w.scope, c.id)).toMatchObject({ status: "succeeded", payment: { signature: chain.transfers[0]!.signature } });
    await w.consistent();
  });
});

describe("discount codes", () => {
  test("lower the base fee for the periods they last, and leave the signed ceiling alone", async () => {
    const w = await world();
    expect(await preview(db, w.scope, { customerId: "a", planId: "max", discountCode: " Launch20 " })).toMatchObject({ change: "new", dueNow: "32", discount: { code: "LAUNCH20", amount: "8", periods: 2 } });
    const s = await w.subscribe("a", "max", { code: "launch20" });
    expect(s.attached.discount).toEqual({ code: "LAUNCH20", amount: "8", periods: 2 });
    const first = (await invoicesOf(s.id))[0]!;
    expect(first).toMatchObject({ kind: "activation", status: "paid", total: usdc("32") });
    expect(await linesOf(first.id)).toEqual({ base: "40", discount: "-8" });
    expect(chain.subscriptions.get((await sub(s.id)).subscriptionPda!)!.amount).toBe(usdc("40"));

    // Removing the code from the config does not touch a discount that is running.
    await applyConfig(db, w.scope, toDocument({ ...config, discounts: [] }));
    for (const h of [10, 20]) {
      await at(s.id, h, MIN);
      await w.tick();
      await w.consistent();
    }
    expect(paidBy(s.wallet)).toEqual(["32", "32", "40"]);
    expect(await linesOf((await invoicesOf(s.id)).at(-1)!.id)).toEqual({ base: "40" });
    expect(await redemptions(w.scope, "LAUNCH20")).toEqual(["redeemed"]);
  });

  test("round up in the customer's favour, and 100% off pulls nothing", async () => {
    const w = await world();
    const a = await w.subscribe("a", "basic", { code: "third" });
    // 5 × 33.333333% = 1.66666665, taken off as 1.666667.
    expect(paidBy(a.wallet)).toEqual(["3.333333"]);
    const b = await w.subscribe("b", "basic", { code: "FREEBIE", wallet: chain.wallet(usdc("5")) });
    expect(paidBy(b.wallet)).toEqual([]);
    expect(await linesOf((await invoicesOf(b.id))[0]!.id)).toEqual({ base: "5", discount: "-5" });
    await at(b.id, 10, MIN);
    await w.tick();
    expect(paidBy(b.wallet)).toEqual(["5"]);
    await w.consistent();
  });

  test("are refused with a reason", async () => {
    const w = await world();
    const refused = (planId: string, discountCode: string) => attach(db, w.scope, { customerId: "a", planId, discountCode }).then(() => "accepted", (e: { code: string; details: { reason: string } }) => `${e.code}: ${e.details.reason}`);
    expect(await refused("max", "nope")).toBe("discount_not_available: unknown");
    expect(await refused("max", "OLD")).toBe("discount_not_available: expired");
    expect(await refused("basic", "ONLY3")).toBe("discount_not_available: plan");
    expect(await refused("tab", "LAUNCH20")).toBe("discount_not_available: plan");
    await w.subscribe("a", "max", { code: "ONLY3" });
    chain.cancel([...chain.subscriptions.keys()].at(-1)!);
    await reconcileAll(db, w.chains);
    chain.advance(11 * HOUR_MS);
    await w.tick();
    expect(await refused("max", "ONLY3")).toBe("discount_not_available: used");
  });

  test("a limited code is used by no more customers than it allows, however many sign at once", async () => {
    const w = await world();
    const people = await Promise.all(Array.from({ length: 8 }, async (_, i) => ({ ...(await w.start(`c${i}`, "max", "ONLY3")), wallet: chain.wallet(usdc("100")) })));
    // Everyone's transaction is built while the code is still free.
    const signed = await Promise.all(people.map(async (p) => ({ ...p, tx: chain.walletSign((await w.prepare(p.sessionId, p.wallet)).transaction, p.wallet) })));
    const r = await Promise.allSettled(signed.map((p) => submitCheckout(db, w.chains, settings, p.sessionId, p.tx)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3);
    for (const x of r) if (x.status === "rejected") expect(x.reason).toMatchObject({ code: "discount_not_available", details: { reason: "limit" }, message: expect.stringContaining("40 USDC is due today") });
    expect(await redemptions(w.scope, "ONLY3")).toEqual(["redeemed", "redeemed", "redeemed"]);
    expect(chain.transfers.map((t) => formatBaseUnits(t.amount))).toEqual(["30", "30", "30"]);

    // The others are shown the full price, and pay it only by signing again.
    const loser = signed[r.findIndex((x) => x.status === "rejected")]!;
    expect(await getCheckout(db, w.chains, loser.sessionId, chain.now())).toMatchObject({ status: "open", discount: null, firstCharge: "40" });
    await w.pay(loser.sessionId, loser.wallet);
    expect(paidBy(loser.wallet)).toEqual(["40"]);
    await w.consistent();
  });

  test("a checkout that fails gives its use back", async () => {
    const w = await world({ discounts: [{ code: "ONE", percentOff: 50, periods: 1, maxRedemptions: 1 }] });
    const a = await w.start("a", "max", "ONE");
    const wallet = chain.wallet(usdc("100"));
    chain.sendModes.push("drop");
    await w.pay(a.sessionId, wallet);
    expect(await redemptions(w.scope, "ONE")).toEqual(["reserved"]);
    await expect(w.start("b", "max", "ONE")).rejects.toMatchObject({ details: { reason: "limit" } });
    chain.advance(3 * MIN);
    await resolveSubmittedCheckouts(db, w.chains, chain.now());
    expect(await redemptions(w.scope, "ONE")).toEqual(["released"]);
    await w.subscribe("b", "max", { code: "ONE" });
    await expect(w.pay(a.sessionId, wallet)).rejects.toMatchObject({ code: "discount_not_available" });
    expect(paidBy(wallet)).toEqual([]);
  });

  test("typed on the checkout page, a code changes the price and voids a transaction built before it", async () => {
    const w = await world();
    const s = await w.start("a", "max");
    const wallet = chain.wallet(usdc("100"));
    expect(await getCheckout(db, w.chains, s.sessionId, chain.now())).toMatchObject({ acceptsDiscount: true, firstCharge: "40", discount: null });
    const before = chain.walletSign((await w.prepare(s.sessionId, wallet)).transaction, wallet);
    await setCheckoutDiscount(db, s.sessionId, "third");
    expect(await getCheckout(db, w.chains, s.sessionId, chain.now())).toMatchObject({ firstCharge: "26.666666", base: "40", discount: { code: "THIRD", amount: "13.333334", periods: "forever" } });
    await expect(submitCheckout(db, w.chains, settings, s.sessionId, before)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(setCheckoutDiscount(db, s.sessionId, "nope")).rejects.toMatchObject({ code: "discount_not_available" });
    // Attaching again keeps the code that was typed.
    expect((await w.start("a", "max")).attached.discount).toMatchObject({ code: "THIRD" });
    await setCheckoutDiscount(db, s.sessionId, null);
    expect((await getCheckout(db, w.chains, s.sessionId, chain.now())).firstCharge).toBe("40");
    await setCheckoutDiscount(db, s.sessionId, "LAUNCH20");
    await w.pay(s.sessionId, wallet);
    expect(paidBy(wallet)).toEqual(["32"]);
    await expect(setCheckoutDiscount(db, s.sessionId, "THIRD")).rejects.toMatchObject({ code: "checkout_closed" });
  });

  test("an upgrade credits what was paid, not the list price, and keeps what is left of the discount", async () => {
    const w = await world();
    const s = await w.subscribe("a", "basic", { code: "LAUNCH20" }); // paid 4 of 5
    await at(s.id, 5);
    // Half of 4 back; Max at 40 with the second discounted period: 32.
    expect(await preview(db, w.scope, { customerId: "a", planId: "max" })).toMatchObject({ change: "upgrade", credit: "2", dueNow: "30", discount: { code: "LAUNCH20", amount: "8", periods: 1 } });
    const up = await w.start("a", "max");
    expect(up.attached).toMatchObject({ proration: { credit: "2", dueNow: "30" }, discount: { periods: 1 } });
    await w.pay(up.sessionId, s.wallet);
    expect(paidBy(s.wallet)).toEqual(["4", "30"]);
    expect(await linesOf((await invoicesOf(up.id))[0]!.id)).toEqual({ base: "40", discount: "-8", proration: "-2" });
    expect(await redemptions(w.scope, "LAUNCH20")).toEqual(["carried", "redeemed"]); // one use, not two
    await w.consistent();
    await at(up.id, 10, MIN);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["4", "30", "40"]); // both periods used up
    await w.consistent();
  });

  test("a free period earns no credit, and a code on an upgrade that would lose credit is refused", async () => {
    const w = await world();
    const s = await w.subscribe("a", "basic", { code: "FREEBIE" });
    await at(s.id, 1);
    expect(await preview(db, w.scope, { customerId: "a", planId: "max" })).toMatchObject({ change: "upgrade", credit: "0", dueNow: "40" });
    const b = await w.subscribe("b", "basic");
    await at(b.id, 1);
    await expect(preview(db, w.scope, { customerId: "b", planId: "max", discountCode: "FREEBIE" })).rejects.toMatchObject({ code: "discount_not_available", details: { reason: "scheduled" } });
    expect(await preview(db, w.scope, { customerId: "b", planId: "max", discountCode: "ONLY3" })).toMatchObject({ change: "upgrade", credit: "4.5", dueNow: "25.5" });
  });

  test("moves along with a scheduled downgrade", async () => {
    const w = await world();
    const s = await w.subscribe("a", "max", { code: "THIRD" });
    expect(await attach(db, w.scope, { customerId: "a", planId: "basic" })).toMatchObject({ status: "scheduled" });
    await at(s.id, 10, MIN);
    await w.tick();
    const [next] = (await getCustomer(db, w.scope, "a")).pendingCheckouts;
    expect(next).toMatchObject({ planId: "basic", amount: "3.333333" });
    await w.pay(next!.id, s.wallet);
    expect(paidBy(s.wallet).at(-1)).toBe("3.333333");
    await w.consistent();
  });

  test("a push lists each code that changed, and reading the config back keeps them", async () => {
    const w = await world();
    const doc = toDocument({
      ...config,
      discounts: [{ code: "LAUNCH20", percentOff: 25, periods: 2 }, { code: "THIRD", percentOff: "33.333333", periods: "forever" }, { code: "NEW", amountOff: usdc("1"), periods: 1 }],
    });
    const { changes } = await applyConfig(db, w.scope, doc, { dryRun: true });
    expect(changes.filter((c) => c.kind === "discount")).toEqual([
      { kind: "discount", id: "LAUNCH20", action: "update" },
      { kind: "discount", id: "THIRD", action: "unchanged" },
      { kind: "discount", id: "NEW", action: "create" },
      ...["ONLY3", "FREEBIE", "OLD"].map((id) => ({ kind: "discount", id, action: "archive" })),
    ]);
    const back = await getConfig(db, w.scope);
    expect(back.discounts.map((d) => d.code)).toEqual(["LAUNCH20", "THIRD", "ONLY3", "FREEBIE", "OLD"]);
    expect((await applyConfig(db, w.scope, back)).changes.every((c) => c.action === "unchanged")).toBe(true);
  });
});

describe("trials", () => {
  // 20 USDC × 7 of 10 hours.
  const FIRST = "14";

  test("nothing is pulled at signing; the first charge is for what is left of the period, then full ones", async () => {
    const w = await world();
    const s = await w.start("a", "pro");
    expect(s.attached.trial).toEqual({ hours: 3, firstCharge: FIRST });
    expect(await getCheckout(db, w.chains, s.sessionId, chain.now())).toMatchObject({ firstCharge: "0", trial: { hours: 3, firstCharge: FIRST, endsAt: new Date(chain.now().getTime() + 3 * HOUR_MS).toISOString() } });
    const wallet = chain.wallet(usdc("100"));
    expect(await w.pay(s.sessionId, wallet)).toMatchObject({ status: "completed" });

    const row = await sub(s.id);
    const ends = new Date(row.periodAnchor.getTime() + 3 * HOUR_MS);
    expect(row).toMatchObject({ status: "active", wallet, trialEndsAt: ends, trialConvertedAt: null });
    // Confirmed on-chain, with no money and no invoice.
    expect(await db.select().from(settlementAttempts).where(eq(settlementAttempts.subscriptionId, s.id))).toMatchObject([{ status: "confirmed", amount: 0n, onchainPeriodStart: row.periodAnchor, invoiceId: null }]);
    expect(await invoicesOf(s.id)).toEqual([]);
    expect((await w.events()).map((e) => [e.type, e.reason])).toEqual([["subscription.ended", "replaced"], ["subscription.activated", undefined]]);
    expect(await w.events("subscription.activated")).toMatchObject([{ trialEndsAt: ends.toISOString(), firstCharge: { at: ends.toISOString(), amount: FIRST } }]);
    await w.tick();
    expect(paidBy(wallet)).toEqual([]);
    await w.consistent();

    await at(s.id, 3);
    await w.tick();
    expect(paidBy(wallet)).toEqual([FIRST]);
    const inv = (await invoicesOf(s.id))[0]!;
    expect(inv).toMatchObject({ kind: "activation", status: "paid", periodStart: row.periodAnchor });
    expect(await linesOf(inv.id)).toEqual({ base: "20", trial: "-6" });
    expect(await w.events("payment.succeeded")).toMatchObject([{ kind: "activation", amount: FIRST }]);
    await w.consistent();
    await w.tick();
    await at(s.id, 10, MIN);
    await w.tick();
    expect(paidBy(wallet)).toEqual([FIRST, "20"]);
    await w.consistent();
  });

  test("subscription.trial_ending is sent once, before the end, with the date and amount", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro", { code: "LAUNCH20" });
    await at(s.id, 1);
    await w.tick();
    expect(await w.events("subscription.trial_ending")).toEqual([]);
    await at(s.id, 1.5);
    await Promise.all([w.tick(), w.tick()]);
    await w.tick();
    const { trialEndsAt } = await sub(s.id);
    // 16 after the discount, 7 of 10 hours.
    expect(await w.events("subscription.trial_ending")).toMatchObject([{ customerId: "a", planId: "pro", trialEndsAt: trialEndsAt!.toISOString(), firstCharge: { at: trialEndsAt!.toISOString(), amount: "11.2" } }]);
    const portal = await getPortal(db, w.chains, (await createPortalSession(db, w.scope, { customerId: "a" }, "http://x")).url.split("/").pop()!);
    expect(portal.extras[s.id]).toMatchObject({ trial: { endsAt: trialEndsAt!.toISOString(), firstCharge: { amount: "11.2" } }, discount: { code: "LAUNCH20" } });
    await at(s.id, 3);
    await Promise.all([w.tick(), w.tick()]);
    expect(paidBy(s.wallet)).toEqual(["11.2"]);
    expect(await linesOf((await invoicesOf(s.id))[0]!.id)).toEqual({ base: "20", discount: "-4", trial: "-4.8" });
    await at(s.id, 10, MIN);
    await w.tick();
    await at(s.id, 20, MIN);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual(["11.2", "16", "20"]); // the partial period was the first of two
    await w.consistent();
  });

  test("cancelled before the end, it costs nothing and ends with the trial", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    await at(s.id, 1);
    chain.cancel((await sub(s.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    const row = await sub(s.id);
    expect(row).toMatchObject({ status: "canceling", cancelAt: row.trialEndsAt });
    expect(await w.events("subscription.canceled")).toMatchObject([{ endsAt: row.trialEndsAt!.toISOString() }]);
    await w.consistent();
    await at(s.id, 2.9);
    await w.tick();
    expect(await w.events("subscription.trial_ending")).toEqual([]);
    expect((await check(db, w.scope, { customerId: "a", featureId: "message" })).allowed).toBe(true);
    await at(s.id, 3);
    await w.tick();
    expect((await sub(s.id)).status).toBe("ended");
    await at(s.id, 10, MIN);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual([]);
    expect(await invoicesOf(s.id)).toEqual([]);
    await w.consistent();
  });

  test("a cancellation nobody had read yet still costs nothing, even when the worker comes late", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    await at(s.id, 2.99);
    chain.cancel((await sub(s.id)).subscriptionPda!);
    await at(s.id, 5);
    await w.tick();
    expect(await sub(s.id)).toMatchObject({ status: "ended", endedReason: "canceled" });
    expect(paidBy(s.wallet)).toEqual([]);
    expect(await invoicesOf(s.id)).toEqual([]);
    expect((await w.events()).map((e) => e.type)).not.toContain("invoice.finalized");
  });

  test("resumed during the trial, it charges as if nothing happened", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    const pda = (await sub(s.id)).subscriptionPda!;
    chain.cancel(pda);
    await reconcileAll(db, w.chains);
    chain.resume(pda);
    await reconcileAll(db, w.chains);
    expect(await sub(s.id)).toMatchObject({ status: "active", cancelAt: null });
    await at(s.id, 3);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual([FIRST]);
    // From here a cancellation is an ordinary one: paid for, so it runs to the period's end.
    chain.cancel(pda);
    await reconcileAll(db, w.chains);
    const row = await sub(s.id);
    expect(row.cancelAt).toEqual(new Date(row.periodAnchor.getTime() + HOURS * HOUR_MS));
    await w.consistent();
  });

  test("a first charge that fails is retried, and a late worker charges the same amount", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro", { wallet: chain.wallet(0n) });
    await at(s.id, 6); // three hours late
    await w.tick();
    expect((await sub(s.id)).status).toBe("past_due");
    expect(await w.events("payment.failed")).toMatchObject([{ kind: "activation", amount: FIRST }]);
    chain.balances.set(s.wallet, usdc("50"));
    chain.advance(MIN);
    await w.tick();
    expect(paidBy(s.wallet)).toEqual([FIRST]);
    expect((await sub(s.id)).status).toBe("active");
    await w.consistent();
  });

  test("when the whole first period was missed, only the next one is charged", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    await at(s.id, 10, MIN);
    await w.tick();
    expect((await invoicesOf(s.id)).map((i) => [i.kind, i.status, i.total])).toEqual([["renewal", "paid", usdc("20")]]);
    expect(paidBy(s.wallet)).toEqual(["20"]);
    await w.consistent();
  });

  test("a full discount on the first period converts without a pull", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro", { code: "FREEBIE" });
    await at(s.id, 3);
    await w.tick();
    expect((await invoicesOf(s.id))[0]).toMatchObject({ kind: "activation", status: "paid", total: 0n });
    expect((await sub(s.id)).trialConvertedAt).not.toBeNull();
    chain.cancel((await sub(s.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    await w.consistent();
  });

  test("no overage builds up during a trial; after it, overage bills as usual", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    await track(db, w.scope, { customerId: "a", featureId: "message", value: "100" });
    expect((await check(db, w.scope, { customerId: "a", featureId: "message" })).allowed).toBe(false);
    await at(s.id, 3);
    expect((await check(db, w.scope, { customerId: "a", featureId: "message" })).allowed).toBe(true);
    await track(db, w.scope, { customerId: "a", featureId: "message", value: "200" });
    await w.tick();
    await w.tick();
    expect(paidBy(s.wallet).reduce((n, x) => n + Number(x), 0)).toBe(16);
    await w.consistent();
  });

  test("one per customer", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    chain.cancel((await sub(s.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    await at(s.id, 10, MIN);
    await w.tick();
    expect(await preview(db, w.scope, { customerId: "a", planId: "pro" })).toMatchObject({ dueNow: "20" });
    const again = await w.subscribe("a", "pro", { wallet: s.wallet });
    expect(again.attached.trial).toBeUndefined();
    expect(paidBy(s.wallet)).toEqual(["20"]);
    await w.consistent();
  });

  test("one per wallet and plan: the checkout says so and shows the price before anything is signed", async () => {
    const w = await world();
    const a = await w.subscribe("a", "pro");
    chain.cancel((await sub(a.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    await at(a.id, 10, MIN);
    await w.tick();
    const b = await w.start("b", "pro");
    expect(b.attached.trial).toBeDefined(); // the wallet is not known yet
    await expect(w.prepare(b.sessionId, a.wallet)).rejects.toMatchObject({ code: "trial_not_available", message: expect.stringContaining("20 USDC is due today") });
    expect(await getCheckout(db, w.chains, b.sessionId, chain.now())).toMatchObject({ trial: null, firstCharge: "20" });
    await w.pay(b.sessionId, a.wallet);
    expect(paidBy(a.wallet)).toEqual(["20"]);
  });

  test("two customers signing with one wallet at the same moment get one trial", async () => {
    const w = await world();
    const wallet = chain.wallet(usdc("100"));
    const both = await Promise.all(["a", "b"].map(async (c) => ({ ...(await w.start(c, "pro")) })));
    const signed = [];
    for (const b of both) signed.push({ ...b, tx: chain.walletSign((await w.prepare(b.sessionId, wallet)).transaction, wallet) });
    const r = await Promise.allSettled(signed.map((b) => submitCheckout(db, w.chains, settings, b.sessionId, b.tx)));
    expect(r.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(r.find((x) => x.status === "rejected")).toMatchObject({ reason: { code: "trial_not_available" } });
    expect((await db.select().from(subscriptions).where(and(eq(subscriptions.orgId, w.scope.orgId), sql`trial_ends_at is not null`)))).toHaveLength(1);
  });

  test("an activation still in flight becomes a trial when the worker sees it land", async () => {
    const w = await world();
    const s = await w.start("a", "pro", "LAUNCH20");
    chain.sendModes.push("pending");
    expect(await w.pay(s.sessionId, chain.wallet(usdc("50")))).toMatchObject({ status: "submitted" });
    chain.advance(20_000);
    chain.landPending();
    await resolveSubmittedCheckouts(db, w.chains, chain.now());
    const row = await sub(s.id);
    expect(row).toMatchObject({ status: "active", trialEndsAt: new Date(row.periodAnchor.getTime() + 3 * HOUR_MS) });
    expect(row.periodAnchor).toEqual(chain.now());
    expect(await redemptions(w.scope, "LAUNCH20")).toEqual(["redeemed"]);
    await w.consistent();
  });

  test("an upgrade during it charges the new plan in full, and the trial is never charged", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro", { code: "LAUNCH20" });
    await at(s.id, 2);
    // Nothing paid, so nothing to credit; no period of the discount used, so both are left.
    expect(await preview(db, w.scope, { customerId: "a", planId: "max" })).toMatchObject({ change: "upgrade", credit: "0", dueNow: "32", discount: { periods: 2 } });
    const up = await w.start("a", "max");
    await w.pay(up.sessionId, s.wallet);
    expect(await sub(s.id)).toMatchObject({ status: "canceling", replacedBy: up.id });
    await w.consistent();
    await at(s.id, 4);
    await w.tick();
    expect((await sub(s.id)).status).toBe("ended");
    expect(paidBy(s.wallet)).toEqual(["32"]);
    await w.consistent();
  });

  test("an upgrade after it credits the unused part of the shorter first charge", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    await at(s.id, 3);
    await w.tick(); // 14 for 7 hours
    await at(s.id, 6.5); // half of them left
    expect(await preview(db, w.scope, { customerId: "a", planId: "max" })).toMatchObject({ change: "upgrade", credit: "7", dueNow: "33" });
    const up = await w.start("a", "max");
    await w.pay(up.sessionId, s.wallet);
    expect(paidBy(s.wallet)).toEqual([FIRST, "33"]);
    await w.consistent();
  });

  test("a downgrade during it takes effect when the trial ends, with nothing charged", async () => {
    const w = await world();
    const s = await w.subscribe("a", "pro");
    const { trialEndsAt } = await sub(s.id);
    expect(await preview(db, w.scope, { customerId: "a", planId: "free" })).toMatchObject({ change: "downgrade", effectiveAt: trialEndsAt!.toISOString() });
    expect(await attach(db, w.scope, { customerId: "a", planId: "basic" })).toMatchObject({ status: "scheduled", effectiveAt: trialEndsAt!.toISOString() });
    await at(s.id, 3);
    await w.tick();
    expect(await sub(s.id)).toMatchObject({ status: "ended", endedReason: "downgraded" });
    expect(paidBy(s.wallet)).toEqual([]);
    expect((await getCustomer(db, w.scope, "a")).pendingCheckouts).toMatchObject([{ planId: "basic", amount: "5" }]);
  });
});
