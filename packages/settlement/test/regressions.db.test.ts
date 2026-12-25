/**
 * Scenarios from the settlement audit, each a way a customer or a merchant lost
 * money or service. Against a real Postgres and the in-memory FakeChain.
 *
 * Plans, all hourly: Flat 2 USDC (no overage, ceiling 2); Pro 2 USDC with
 * overage at 0.01 capped at 5 (ceiling 7); Max 4 USDC (ceiling 4).
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { defineConfig, feature, plan, toDocument, usdc } from "@usenummo/config";
import { HOUR_MS } from "@usenummo/core";
import { applyConfig, attach, check, clock, createDb, createOrg, createTopUp, getCustomer, schema, track, trackBatch, type Db, type Env, type Scope } from "@usenummo/db";
import type { Chain } from "@usenummo/solana";
import { FakeChain } from "@usenummo/solana/testing";
import {
  type Alert,
  alertSettingsFromEnv,
  Alerts,
  type Chains,
  createPortalSession,
  dispatchWebhooks,
  finalizePayments,
  getCheckout,
  listWebhookDeliveries,
  planIdSeed,
  prepareCheckoutTransaction,
  preparePortalAction,
  reconcileAll,
  registerPublishedPlan,
  resendWebhook,
  resolveSubmittedCheckouts,
  runWorker,
  setWebhookEndpoint,
  type SettlementSettings,
  settleAll,
  settlementTick,
  submitCheckout,
  submitPortalAction,
  verify,
} from "../src/index.ts";
import { closeTestDb, ledgerDrift, testDb } from "../../db/test/helpers.ts";

const { checkoutSessions, invoiceLines, invoices, outbox, payments, settlementAttempts, subscriptions, webhookEndpoints } = schema;
const MIN = 60_000;
const MERCHANT = "merchant_wallet";

const credits = (included: number) => ({ feature: "credits", included, reset: "period" as const });
const config = defineConfig({
  features: [
    feature({ id: "message", type: "metered" }),
    feature({ id: "credits", type: "credit_system", rates: [{ feature: "message", credits: 1 }] }),
  ],
  topUps: [{ feature: "credits", price: usdc("1"), per: 100, min: usdc("1"), max: usdc("50") }],
  plans: [
    plan({ id: "free", version: 1, name: "Free", default: true, items: [{ feature: "credits", included: 10, reset: "30d" }] }),
    plan({ id: "flat", version: 1, name: "Flat", price: { amount: usdc("2"), period: "1h" }, items: [credits(100)] }),
    plan({ id: "pro", version: 1, name: "Pro", price: { amount: usdc("2"), period: "1h" }, items: [{ ...credits(100), overage: { price: usdc("0.01"), per: 1, cap: usdc("5") } }] }),
    plan({ id: "max", version: 1, name: "Max", price: { amount: usdc("4"), period: "1h" }, items: [credits(500)] }),
  ],
});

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
  // Passes cover the whole database, and these tests count what a pass sees: retire what others left behind.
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

/** The chain with some methods replaced, as an RPC endpoint having a bad day. */
function wrap(over: Partial<Record<keyof Chain, unknown>>): Chain {
  return new Proxy(chain, {
    get: (t, k) => {
      if (k in over) return over[k as keyof Chain];
      const v = (t as unknown as Record<PropertyKey, unknown>)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as unknown as Chain;
}

async function world(env: Env = "test") {
  const scope: Scope = { orgId: await createOrg(db, "regressions"), env };
  await applyConfig(db, scope, toDocument(config));
  for (const [id, amount] of [["flat", "2"], ["pro", "7"], ["max", "4"]] as const) {
    const p = chain.createPlan({ owner: MERCHANT, planId: planIdSeed(scope, id, 1), amount: usdc(amount), periodHours: 1 });
    await registerPublishedPlan(db, chain, scope, id, 1, p.address);
  }
  const chains: Chains = { [env]: chain };
  const start = async (customerId: string, planId: string) => {
    const a = await attach(db, scope, { customerId, planId }, { publicUrl: settings.publicUrl });
    return { sessionId: a.checkoutUrl!.split("/").pop()!, id: a.subscriptionId! };
  };
  const pay = async (sessionId: string, wallet: string) => {
    const { transaction } = await prepareCheckoutTransaction(db, chains, sessionId, wallet, chain.now());
    return submitCheckout(db, chains, settings, sessionId, chain.walletSign(transaction, wallet));
  };
  const subscribe = async (customerId: string, planId: string, wallet = chain.wallet(usdc("50"))) => {
    const s = await start(customerId, planId);
    const done = await pay(s.sessionId, wallet);
    return { ...s, wallet, done };
  };
  const tick = (c: Chain = chain, over: Partial<SettlementSettings> = {}) => settleAll(db, { [env]: c }, { ...settings, ...over });
  const consistent = async () => {
    expect((await verify(db, chain, scope, chain.now())).differences.filter((d) => d.severity === "drift")).toEqual([]);
    expect(await ledgerDrift(db, scope)).toEqual([]);
  };
  return { scope, chains, start, pay, subscribe, tick, consistent };
}

const sub = async (id: string) => (await db.select().from(subscriptions).where(eq(subscriptions.id, id)))[0]!;
const invoicesOf = async (id: string) => db.select().from(invoices).where(eq(invoices.subscriptionId, id)).orderBy(invoices.createdAt);
const attemptsOf = async (id: string) => db.select().from(settlementAttempts).where(eq(settlementAttempts.subscriptionId, id)).orderBy(settlementAttempts.createdAt);
const paidBy = (wallet: string) => chain.transfers.filter((t) => t.from === wallet).map((t) => t.amount);
const creditsOf = async (scope: Scope, c: string) => (await getCustomer(db, scope, c)).balances.find((b) => b.featureId === "credits")?.balance;

/** A dropped fork: the transaction never happened, although we saw it confirmed. */
function dropFork(signature: string) {
  const i = chain.transfers.findIndex((t) => t.signature === signature);
  const [t] = chain.transfers.splice(i, 1);
  chain.balances.set(t!.from, chain.balances.get(t!.from)! + t!.amount);
  chain.balances.set(t!.to, chain.balances.get(t!.to)! - t!.amount);
  for (const s of chain.subscriptions.values()) if (s.subscriber === t!.from) s.amountPulledInPeriod -= t!.amount;
  (chain as unknown as { txs: Map<string, unknown> }).txs.delete(signature);
}

describe("1. a pass that takes a while", () => {
  test("renews in full when it starts before a period boundary and gets there after it", async () => {
    const w = await world();
    const a = await w.subscribe("a", "pro");
    chain.advance(1000);
    const b = await w.subscribe("b", "flat"); // its first pull used the whole ceiling of 2
    await track(db, w.scope, { customerId: "a", featureId: "message", value: "300" });
    chain.setNow(new Date((await sub(b.id)).periodAnchor.getTime() + HOUR_MS - 5_000));
    // Collecting from `a` takes two minutes.
    const slow = wrap({
      preparePull: async (input: Parameters<Chain["preparePull"]>[0]) => {
        if (input.subscriber === a.wallet) chain.advance(2 * MIN);
        return chain.preparePull(input);
      },
    });
    await w.tick(slow, { concurrency: 1 });
    await w.tick();
    expect((await invoicesOf(b.id)).at(-1)).toMatchObject({ kind: "renewal", status: "paid", total: usdc("2"), amountPaid: usdc("2") });
    expect(paidBy(b.wallet)).toEqual([usdc("2"), usdc("2")]);
    await w.consistent();
  });

  test("never writes off a base fee: if the ceiling seems too small, the invoice waits and the operator hears of it", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.advance(HOUR_MS + MIN);
    // A node that claims this period's ceiling is already used.
    const wrong = wrap({
      getSubscription: async (addr: string) => {
        const s = (await chain.getSubscription(addr))!;
        return { ...s, currentPeriodStart: new Date(s.currentPeriodStart.getTime() + HOUR_MS), amountPulledInPeriod: usdc("2") };
      },
    });
    const r = await w.tick(wrong);
    expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ kind: "renewal", status: "open", total: usdc("2") });
    expect(r.stuck).toMatchObject([{ subscriptionId: a.id, reason: expect.stringContaining("only overage may be written off") }]);
    await w.tick();
    expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ status: "paid", amountPaid: usdc("2") });
  });
});

describe("2. pulls that fail for our reasons", () => {
  for (const kind of ["unknown", "transient", "unauthorized"] as const) {
    test(`${kind}: the customer stays active, the pull backs off, and the operator is told`, async () => {
      const w = await world();
      const a = await w.subscribe("a", "flat");
      chain.advance(HOUR_MS + MIN);
      let sends = 0;
      const broke = wrap({ send: async () => (sends++, { ok: false, definite: true, error: { kind, code: null, message: "Transaction simulation failed" } }) });
      let last = await w.tick(broke);
      for (let i = 0; i < 40; i++) {
        chain.advance(MIN);
        last = await w.tick(broke);
      }
      const s = await sub(a.id);
      expect([s.status, s.pastDueSince, s.endedReason]).toEqual(["active", null, null]);
      expect((await invoicesOf(a.id)).at(-1)!.status).toBe("open");
      expect(sends).toBeGreaterThan(3);
      expect(sends).toBeLessThan(20); // not once per pass
      expect(last.stuck).toMatchObject([{ subscriptionId: a.id, reason: expect.stringContaining(kind) }]);
      expect((await db.select().from(outbox).where(eq(outbox.orgId, w.scope.orgId))).map((e) => e.eventType)).not.toContain("payment.failed");

      chain.advance(HOUR_MS / 6);
      for (let i = 0; i < 60 && (await sub(a.id)).pullFailures > 0; i++) {
        chain.advance(MIN);
        await w.tick();
      }
      expect(await sub(a.id)).toMatchObject({ status: "active", pullFailures: 0, pullRetryAt: null });
      expect(paidBy(a.wallet)).toHaveLength(2);
      expect((await w.tick()).stuck).toEqual([]);
      await w.consistent();
    });
  }

  test("a wallet that closed its USDC account is past due, not stuck", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.advance(HOUR_MS + MIN);
    chain.balances.delete(a.wallet);
    const r = await w.tick();
    expect((await sub(a.id)).status).toBe("past_due");
    expect(r.stuck).toEqual([]);
  });
});

describe("3. trouble in one place", () => {
  test("a test checkout that cannot be resolved holds up neither live nor the next checkout", async () => {
    const live = await world("live");
    const l = await live.subscribe("l", "flat");
    const testing = await world("test");
    const bad = await testing.start("t", "flat");
    const good = await testing.start("g", "flat");
    chain.sendModes.push("pending", "pending");
    await testing.pay(bad.sessionId, chain.wallet(usdc("9")));
    await testing.pay(good.sessionId, chain.wallet(usdc("9")));
    chain.landPending();
    const signature = (await db.select().from(checkoutSessions).where(eq(checkoutSessions.id, bad.sessionId)))[0]!.signature!;
    chain.advance(HOUR_MS + MIN);
    const flaky = wrap({
      getStatuses: async (sigs: string[]) => {
        if (sigs.includes(signature)) throw new Error("devnet RPC down");
        return chain.getStatuses(sigs);
      },
    });
    const r = await settlementTick(db, { test: flaky, live: chain }, settings);
    expect(r!.errors).toContainEqual({ subscriptionId: `checkout ${bad.sessionId}`, error: "devnet RPC down" });
    expect((await invoicesOf(l.id)).at(-1)).toMatchObject({ kind: "renewal", status: "paid" });
    expect((await sub(good.id)).status).toBe("active");

    // Even a test environment that throws outright leaves live alone.
    chain.advance(HOUR_MS);
    await settlementTick(db, { test: wrap({ getStatuses: async () => Promise.reject(new Error("down")), getSubscription: async () => Promise.reject(new Error("down")) }), live: chain }, settings);
    expect((await invoicesOf(l.id)).filter((i) => i.kind === "renewal" && i.status === "paid")).toHaveLength(2);
  });

  test("a worker running both does not wait for a hanging test environment to settle live", async () => {
    const live = await world("live");
    const l = await live.subscribe("l", "flat");
    const testing = await world("test");
    await testing.subscribe("t", "flat");
    chain.advance(HOUR_MS + MIN);
    const stop = new AbortController();
    let release!: () => void;
    const hang = new Promise<never>((_, reject) => (release = () => reject(new Error("gave up"))));
    hang.catch(() => {});
    const done = runWorker(db, { test: wrap({ getSubscription: () => hang, getSubscriptions: () => hang }), live: chain }, settings, { settleEveryMs: 50, log: () => {}, signal: stop.signal });
    try {
      await expect.poll(async () => (await invoicesOf(l.id)).at(-1)!, { timeout: 10_000 }).toMatchObject({ kind: "renewal", status: "paid" });
    } finally {
      release();
      stop.abort();
      await done;
    }
  });
});

describe("4. a returning customer", () => {
  test("subscribes again with the same wallet once the old subscription has run out", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.cancel((await sub(a.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    chain.advance(10 * MIN);

    // Cancelled but still running: the program would refuse, so we say when it works.
    const other = await w.start("b", "flat");
    await expect(w.pay(other.sessionId, a.wallet)).rejects.toMatchObject({ code: "wallet_not_ready", message: expect.stringContaining("runs until") });

    chain.advance(HOUR_MS);
    await w.tick();
    expect((await sub(a.id)).status).toBe("ended");
    const again = await w.subscribe("a", "flat", a.wallet);
    expect(again.done.status).toBe("completed");
    const s = await sub(again.id);
    expect(s).toMatchObject({ status: "active", wallet: a.wallet, subscriptionPda: (await sub(a.id)).subscriptionPda });
    expect(paidBy(a.wallet)).toEqual([usdc("2"), usdc("2")]);

    // The new subscription lives on like any other.
    chain.advance(HOUR_MS + MIN);
    await reconcileAll(db, w.chains);
    await w.tick();
    expect((await sub(again.id)).status).toBe("active");
    expect(paidBy(a.wallet)).toHaveLength(3);
    await w.consistent();
  });

  test("the old subscription cannot be mistaken for the new one when the worker had not ended it yet", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.cancel((await sub(a.id)).subscriptionPda!);
    await reconcileAll(db, w.chains);
    chain.advance(HOUR_MS + MIN); // the worker is down
    const b = await w.subscribe("b", "flat", a.wallet);
    expect((await sub(a.id)).status).toBe("ended");
    await reconcileAll(db, w.chains);
    chain.advance(HOUR_MS + MIN);
    await w.tick();
    expect((await sub(b.id)).status).toBe("active");
    expect(paidBy(a.wallet)).toHaveLength(3);
  });

  test("subscribes again after closing the wallet's subscription authority", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.closeAuthority(a.wallet);
    const b = await w.subscribe("b", "flat", a.wallet);
    expect(b.done.status).toBe("completed");
    expect((await sub(a.id)).endedReason).toBe("authority_closed");
    chain.advance(HOUR_MS + MIN);
    await w.tick();
    expect((await sub(b.id)).status).toBe("active");
    await w.consistent();
  });
});

describe("5. records that read as missing", () => {
  test("one bad read ends nothing; reads that agree for five minutes do", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    const pda = (await sub(a.id)).subscriptionPda!;
    const blind = { test: wrap({ getSubscription: async () => null, getSubscriptions: async (x: string[]) => x.map(() => null) }) };
    await reconcileAll(db, blind);
    expect(await sub(a.id)).toMatchObject({ status: "active", onchainMissingReads: 1 });
    // Reads in quick succession are one piece of evidence, not several.
    for (let i = 0; i < 5; i++) await reconcileAll(db, blind);
    expect((await sub(a.id)).status).toBe("active");
    // A good read starts over.
    await reconcileAll(db, w.chains);
    expect(await sub(a.id)).toMatchObject({ status: "active", onchainMissingReads: 0, onchainMissingSince: null });

    chain.subscriptions.delete(pda);
    for (let i = 0; i < 4; i++) {
      expect((await sub(a.id)).status).toBe("active");
      await reconcileAll(db, w.chains);
      chain.advance(2 * MIN);
    }
    expect(await sub(a.id)).toMatchObject({ status: "ended", endedReason: "revoked" });
  });

  test("settling never ends a subscription over a missing record, and does not pull", async () => {
    const w = await world();
    const a = await w.subscribe("a", "flat");
    chain.advance(HOUR_MS + MIN);
    const blind = wrap({ getSubscription: async () => null });
    for (let i = 0; i < 5; i++) {
      await w.tick(blind);
      chain.advance(2 * MIN);
    }
    expect((await sub(a.id)).status).toBe("active");
    await w.tick();
    expect(paidBy(a.wallet)).toHaveLength(2);
  });

  test("many vanishing in one pass stops the pass and raises an alert", async () => {
    const w = await world();
    const all = [];
    for (const c of ["a", "b", "c", "d"]) all.push(await w.subscribe(c, "flat"));
    const blind = { test: wrap({ getSubscription: async () => null, getSubscriptions: async (x: string[]) => x.map(() => null) }) };
    const sent: Alert[] = [];
    const alerts = new Alerts({ settings: alertSettingsFromEnv({}), sink: async (a) => void sent.push(a), log: () => {} });
    for (let i = 0; i < 6; i++) {
      const r = await reconcileAll(db, blind);
      expect(r.vanished).toEqual([{ env: "test", missing: 4, checked: 4 }]);
      await alerts.reconciliation("test", r);
      chain.advance(2 * MIN);
    }
    for (const s of all) expect(await sub(s.id)).toMatchObject({ status: "active", onchainMissingReads: 0 });
    expect(sent.map((a) => [a.key, a.severity])).toEqual([["vanished:test", "critical"]]);
    await alerts.reconciliation("test", await reconcileAll(db, w.chains));
    expect(sent.at(-1)!.severity).toBe("resolved");
  });
});

describe("6. finality", () => {
  const blindStatuses = () => wrap({ getStatuses: async (s: string[]) => s.map(() => ({ state: "unknown" })) });

  test("a payment is not taken back, or charged again, because the cluster forgets its signature", async () => {
    const w = await world();
    const a = await w.subscribe("a", "pro");
    chain.advance(11 * MIN);
    await finalizePayments(db, blindStatuses(), "test");
    expect((await invoicesOf(a.id))[0]).toMatchObject({ status: "paid", amountPaid: usdc("2") });
    // However often it says so: the program's own counter shows the money moved.
    for (let i = 0; i < 12; i++) {
      chain.advance(3 * MIN);
      await finalizePayments(db, blindStatuses(), "test");
    }
    await w.tick();
    expect(paidBy(a.wallet)).toEqual([usdc("2")]);
    expect((await db.select().from(payments).where(eq(payments.subscriptionId, a.id)))[0]!.status).toBe("finalized");
    await w.consistent();
  });

  test("a payment lost to a dropped fork is reversed after repeated checks and collected once more", async () => {
    const w = await world();
    const a = await w.subscribe("a", "pro");
    chain.finalizeAll();
    await track(db, w.scope, { customerId: "a", featureId: "message", value: "300" }); // 2 USDC of overage
    await w.tick();
    const lost = (await attemptsOf(a.id)).at(-1)!;
    dropFork(lost.signature);
    chain.advance(MIN);
    await w.tick();
    expect((await invoicesOf(a.id)).at(-1)!.status).toBe("paid"); // one look is not enough
    let reverted: unknown[] = [];
    for (let i = 0; i < 8 && reverted.length === 0; i++) {
      chain.advance(3 * MIN);
      reverted = (await finalizePayments(db, chain, "test")).reverted;
    }
    expect(reverted).toMatchObject([{ signature: lost.signature }]);
    expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ kind: "overage", status: "open", amountPaid: 0n });
    await w.consistent();
    await w.tick();
    expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ status: "paid", amountPaid: usdc("2") });
    expect(paidBy(a.wallet)).toEqual([usdc("2"), usdc("2")]);
    await w.consistent();
  });

  test("reversing a top-up takes back what is left of its credits", async () => {
    const w = await world();
    const t = await createTopUp(db, w.scope, { customerId: "u", featureId: "credits", amount: usdc("5") }, { publicUrl: "http://t", reference: () => chain.newReference() });
    const wallet = chain.wallet(usdc("20"));
    await w.pay(t.checkoutUrl.split("/").pop()!, wallet);
    expect(await creditsOf(w.scope, "u")).toBe("510");
    await track(db, w.scope, { customerId: "u", featureId: "message", value: "110" }); // 10 free, 100 bought
    const [p] = await db.select().from(payments).where(eq(payments.orgId, w.scope.orgId));
    dropFork(p!.signature);
    for (let i = 0; i < 8; i++) {
      chain.advance(3 * MIN);
      await finalizePayments(db, chain, "test");
    }
    expect((await db.select().from(payments).where(eq(payments.id, p!.id)))[0]!.status).toBe("reverted");
    expect((await db.select().from(invoices).where(eq(invoices.id, p!.invoiceId)))[0]).toMatchObject({ status: "uncollectible", amountPaid: 0n });
    expect(await creditsOf(w.scope, "u")).toBe("0");
    expect(await ledgerDrift(db, w.scope)).toEqual([]);
  });
});

test("7. a plan replaced by a change that landed after the period boundary does not renew", async () => {
  const w = await world();
  const a = await w.subscribe("a", "pro");
  chain.setNow(new Date((await sub(a.id)).periodAnchor.getTime() + HOUR_MS - 5_000));
  const up = await w.start("a", "max");
  chain.sendModes.push("pending");
  await w.pay(up.sessionId, a.wallet);
  chain.advance(MIN); // past the boundary and its margin
  await w.tick();
  expect((await invoicesOf(a.id)).map((i) => i.kind)).toEqual(["activation"]); // waiting for the change
  chain.landPending();
  await resolveSubmittedCheckouts(db, w.chains);
  await w.tick();
  expect(await sub(a.id)).toMatchObject({ status: "canceling", replacedBy: up.id });
  expect((await invoicesOf(a.id)).map((i) => i.kind)).toEqual(["activation"]);
  expect(paidBy(a.wallet)).toHaveLength(2); // Pro, then the change to Max

  // Not even if the customer resumes the old record with another tool.
  chain.resume((await sub(a.id)).subscriptionPda!);
  await reconcileAll(db, w.chains);
  chain.advance(HOUR_MS);
  await w.tick();
  expect((await invoicesOf(a.id)).map((i) => i.kind)).toEqual(["activation"]);
});

test("8. a height from a node that is ahead does not declare a landed pull expired", async () => {
  const w = await world();
  const a = await w.subscribe("a", "pro");
  chain.advance(HOUR_MS + MIN);
  const split = wrap({
    getStatuses: async (s: string[]) => s.map(() => ({ state: "unknown" })),
    getBlockHeight: async () => (await chain.getBlockHeight()) + 151n,
    getFinalizedBlockHeight: async () => (await chain.getFinalizedBlockHeight()) + 151n,
  });
  await w.tick(split);
  await w.tick();
  expect(paidBy(a.wallet)).toEqual([usdc("2"), usdc("2")]);
  expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ kind: "renewal", status: "paid", amountPaid: usdc("2") });
});

describe("9. one checkout, two transactions", () => {
  test("a transaction replaced by another tab is refused instead of recorded wrongly", async () => {
    const w = await world();
    const { sessionId, id } = await w.start("u", "flat");
    const [A, B] = [chain.wallet(usdc("9")), chain.wallet(usdc("9"))];
    const { transaction } = await prepareCheckoutTransaction(db, w.chains, sessionId, A, chain.now());
    const raced = wrap({
      cosign: async (...x: Parameters<Chain["cosign"]>) => {
        const r = await chain.cosign(...x);
        await prepareCheckoutTransaction(db, w.chains, sessionId, B, chain.now());
        return r;
      },
    });
    await expect(submitCheckout(db, { test: raced }, settings, sessionId, chain.walletSign(transaction, A))).rejects.toMatchObject({ code: "activation_rejected" });
    expect(paidBy(A)).toEqual([]);
    await w.pay(sessionId, B);
    expect((await getCheckout(db, w.chains, sessionId, chain.now())).status).toBe("completed");
    expect((await sub(id)).wallet).toBe(B);
  });

  test("the outcome of an old signature is not applied to a newer one", async () => {
    const w = await world();
    const t = await createTopUp(db, w.scope, { customerId: "u", featureId: "credits", amount: usdc("5") }, { publicUrl: "http://t", reference: () => chain.newReference() });
    const sessionId = t.checkoutUrl.split("/").pop()!;
    const wallet = chain.wallet(usdc("20"));
    chain.sendModes.push("drop");
    await w.pay(sessionId, wallet);
    chain.advance(2 * MIN); // the first transaction can no longer land
    // While the worker is finding that out, the API settles it and the customer signs a new one.
    let calls = 0;
    const raced = wrap({
      getStatuses: async (s: string[]) => {
        const r = await chain.getStatuses(s);
        if (++calls === 2) {
          await resolveSubmittedCheckouts(db, w.chains);
          chain.sendModes.push("pending");
          await w.pay(sessionId, wallet);
        }
        return r;
      },
    });
    await resolveSubmittedCheckouts(db, { test: raced });
    expect((await getCheckout(db, w.chains, sessionId, chain.now())).status).toBe("submitted");
    chain.landPending();
    await resolveSubmittedCheckouts(db, w.chains);
    expect((await getCheckout(db, w.chains, sessionId, chain.now())).status).toBe("completed");
    expect(paidBy(wallet)).toEqual([usdc("5")]);
    expect(await creditsOf(w.scope, "u")).toBe("510");
  });
});

test("11. a pull that lands after its subscription ended is still recorded", async () => {
  const w = await world();
  const a = await w.subscribe("a", "flat");
  chain.advance(HOUR_MS + MIN);
  chain.sendModes.push("pending");
  await w.tick();
  chain.landPending();
  chain.closeAuthority(a.wallet);
  for (let i = 0; i < 4; i++) {
    await reconcileAll(db, w.chains);
    chain.advance(2 * MIN);
  }
  expect((await sub(a.id)).status).toBe("ended");
  await w.tick();
  expect((await attemptsOf(a.id)).map((x) => x.status)).toEqual(["confirmed", "confirmed"]);
  expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ status: "paid", amountPaid: usdc("2") });
  expect((await sub(a.id)).status).toBe("ended");
});

describe("12. two open checkouts", () => {
  test("for different paid plans: only the first charges", async () => {
    const w = await world();
    const [x, y] = [await w.start("u", "flat"), await w.start("u", "max")];
    const wallet = chain.wallet(usdc("20"));
    // Both prepared before either is signed: caught at submit too.
    const second = await prepareCheckoutTransaction(db, w.chains, y.sessionId, wallet, chain.now());
    await w.pay(x.sessionId, wallet);
    await expect(submitCheckout(db, w.chains, settings, y.sessionId, chain.walletSign(second.transaction, wallet))).rejects.toMatchObject({ code: "plan_change_blocked" });
    await expect(w.pay(y.sessionId, chain.wallet(usdc("20")))).rejects.toMatchObject({ code: "plan_change_blocked" });
    expect(paidBy(wallet)).toEqual([usdc("2")]);
    expect((await sub(x.id)).status).toBe("active");
  });

  test("while the first is still confirming, the second waits", async () => {
    const w = await world();
    const [x, y] = [await w.start("u", "flat"), await w.start("u", "max")];
    chain.sendModes.push("pending");
    await w.pay(x.sessionId, chain.wallet(usdc("20")));
    // Told before being asked to sign.
    await expect(prepareCheckoutTransaction(db, w.chains, y.sessionId, chain.wallet(usdc("20")), chain.now())).rejects.toMatchObject({ code: "plan_change_blocked" });
  });
});

describe("13. many customers and merchants", () => {
  test("customers are settled side by side, up to the limit", async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) await w.subscribe(`c${i}`, "flat");
    chain.advance(HOUR_MS + MIN);
    let now = 0;
    let most = 0;
    const counting = wrap({
      preparePull: async (input: Parameters<Chain["preparePull"]>[0]) => {
        most = Math.max(most, ++now);
        await new Promise((r) => setTimeout(r, 100));
        now--;
        return chain.preparePull(input);
      },
    });
    const r = await w.tick(counting, { concurrency: 3 });
    expect(r).toMatchObject({ subscriptions: 6, attempted: 6, pulls: 6, errors: [] });
    expect(most).toBe(3);
    await w.consistent();
  });

  test("a merchant with a dead endpoint and a long queue does not hold up another's webhooks", async () => {
    const [bad, good] = [await world(), await world()];
    const badUrl = `https://bad.test/${bad.scope.orgId}`;
    const goodUrl = `https://good.test/${good.scope.orgId}`;
    await setWebhookEndpoint(db, bad.scope, badUrl);
    await setWebhookEndpoint(db, good.scope, goodUrl);
    await db.insert(outbox).values(Array.from({ length: 300 }, (_, i) => ({ ...bad.scope, eventType: "x", payload: { i } })));
    await db.insert(outbox).values({ ...good.scope, eventType: "x", payload: {} });
    const hits = { bad: 0, good: 0 };
    const stub = (async (url: string, init: RequestInit) => {
      if (url === goodUrl) return hits.good++, new Response("ok");
      hits.bad++;
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("timed out"))));
    }) as unknown as typeof fetch;
    const started = Date.now();
    // Postgres queues to the microsecond and Date cuts to the millisecond, so "now" can come just before the event is due.
    await dispatchWebhooks(db, { now: new Date(Date.now() + 1000), fetch: stub, timeoutMs: 200 });
    expect(hits).toEqual({ bad: 1, good: 1 }); // one timeout, not three hundred
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("14. smaller ones", () => {
  test("overage used before a cancellation takes effect is collected; the last minute takes no more", async () => {
    const w = await world();
    const a = await w.subscribe("a", "pro");
    const s = await sub(a.id);
    chain.cancel(s.subscriptionPda!);
    await reconcileAll(db, w.chains);
    const end = s.periodAnchor.getTime() + HOUR_MS;
    chain.setNow(new Date(end - 90_000));
    await w.tick();
    await track(db, w.scope, { customerId: "a", featureId: "message", value: "120" }); // 0.2 USDC, below the threshold
    chain.setNow(new Date(end - 50_000));
    expect((await check(db, w.scope, { customerId: "a", featureId: "message" })).allowed).toBe(false);
    // A short close window: only the final collection explains the pull.
    await w.tick(chain, { closeWindowMs: () => 0 });
    expect((await invoicesOf(a.id)).at(-1)).toMatchObject({ kind: "overage", status: "paid", total: usdc("0.2") });
    chain.setNow(new Date(end + 1000));
    await w.tick();
    expect((await sub(a.id)).status).toBe("ended");
  });

  test("trackBatch refuses the whole batch when one event is malformed", async () => {
    const w = await world();
    const events = [
      { customerId: "x", featureId: "message", value: "1" },
      { customerId: "y", featureId: "nope", value: "1" },
    ];
    await expect(trackBatch(db, w.scope, events)).rejects.toThrow();
    await check(db, w.scope, { customerId: "x", featureId: "message" }); // creates x if the batch did not
    expect(await creditsOf(w.scope, "x")).toBe("10");
  });

  test("a database connection that drops while idle does not take the process down", async () => {
    const d = createDb(process.env.DATABASE_URL);
    const pool = (d.db as unknown as { $client: import("pg").Pool }).$client;
    const c = await pool.connect();
    const { rows } = await c.query("select pg_backend_pid() as pid");
    c.release();
    await db.execute(sql`select pg_terminate_backend(${rows[0].pid})`);
    await new Promise((r) => setTimeout(r, 200)); // an unhandled 'error' event would fail this run
    expect((await d.db.execute(sql`select 1 as ok`)).rows).toEqual([{ ok: 1 }]);
    await d.close();
  });
});

describe("the worker as a service", () => {
  const down = () => Promise.reject(new Error("connect ECONNREFUSED"));

  test("an RPC outage counts as a failing loop: an alert, and no heartbeat", async () => {
    const w = await world();
    await w.subscribe("a", "flat");
    chain.advance(HOUR_MS + MIN);
    const sent: Alert[] = [];
    let pings = 0;
    const alerts = new Alerts({
      settings: { ...alertSettingsFromEnv({}), heartbeatUrl: "https://hc.test/x" },
      sink: async (a) => void sent.push(a),
      log: () => {},
      fetch: (async () => (pings++, new Response("ok"))) as unknown as typeof fetch,
    });
    const dead = wrap({ getSubscription: down, getSubscriptions: down, getStatuses: down, getPlan: down, getAuthority: down, getAuthorities: down });
    const stop = new AbortController();
    const done = runWorker(db, { test: dead }, settings, { settleEveryMs: 20, reconcileEveryMs: 20, alerts, log: () => {}, signal: stop.signal });
    try {
      await expect.poll(() => sent.map((a) => a.key).sort(), { timeout: 10_000 }).toEqual(["loop:reconcile:test", "loop:settle:test"]);
      expect(pings).toBe(0);
    } finally {
      stop.abort();
      await done;
    }
  });

  test("a signal in the middle of a pass stops the worker when the pass ends, not an interval later", async () => {
    await world();
    const stop = new AbortController();
    const started = Date.now();
    const done = runWorker(db, { test: chain }, settings, { settleEveryMs: 60_000, reconcileEveryMs: 60_000, dispatchEveryMs: 60_000, log: () => {}, signal: stop.signal });
    stop.abort(); // the first passes are running
    await done;
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("webhook deliveries", () => {
  async function merchant() {
    const w = await world();
    return { ...w, url: `https://hooks.test/${w.scope.orgId}` };
  }
  const status = (code: number, seen: string[] = []) => (async (url: string) => (seen.push(url), new Response("x", { status: code }))) as unknown as typeof fetch;

  test("a new endpoint gets what the old one had not received, but no history", async () => {
    const w = await merchant();
    await db.insert(outbox).values({ ...w.scope, eventType: "before", payload: {} });
    await setWebhookEndpoint(db, w.scope, w.url);
    await db.insert(outbox).values({ ...w.scope, eventType: "after", payload: {} });
    await dispatchWebhooks(db, { now: new Date(Date.now() + 1000), fetch: status(500) });
    await setWebhookEndpoint(db, w.scope, `${w.url}/new`);
    const seen: string[] = [];
    await dispatchWebhooks(db, { now: new Date(Date.now() + 1000), fetch: status(200, seen) });
    expect(seen).toEqual([`${w.url}/new`]);
    expect((await listWebhookDeliveries(db, w.scope)).events.map((e) => [e.type, e.state])).toEqual([["after", "delivered"], ["before", "pending"]]);
  });

  test("retries go on for about three days", async () => {
    const w = await merchant();
    await setWebhookEndpoint(db, w.scope, w.url);
    await db.insert(outbox).values({ ...w.scope, eventType: "x", payload: {} });
    const start = Date.now();
    let at = start;
    for (let i = 0; i < 100; i++) {
      await dispatchWebhooks(db, { now: new Date(at), fetch: status(500) });
      const [e] = (await listWebhookDeliveries(db, w.scope)).events;
      if (e!.state === "dead") break;
      at = new Date(e!.nextAttemptAt!).getTime();
    }
    expect((await listWebhookDeliveries(db, w.scope, { status: "dead" })).events).toHaveLength(1);
    expect((at - start) / 86_400_000).toBeGreaterThan(2.8);
    expect((at - start) / 86_400_000).toBeLessThan(3.3);
  });

  test("the log pages and filters, and any event can be sent again", async () => {
    const w = await merchant();
    await db.insert(outbox).values(Array.from({ length: 5 }, (_, i) => ({ ...w.scope, eventType: `e${i}`, payload: { i } })));
    await expect(resendWebhook(db, w.scope, "evt_1")).rejects.toMatchObject({ code: "invalid_request" }); // no endpoint
    await setWebhookEndpoint(db, w.scope, w.url);
    const first = await listWebhookDeliveries(db, w.scope, { limit: 2 });
    expect(first.events.map((e) => e.type)).toEqual(["e4", "e3"]);
    const second = await listWebhookDeliveries(db, w.scope, { limit: 3, cursor: first.nextCursor! });
    expect([second.events.map((e) => e.type), second.nextCursor]).toEqual([["e2", "e1", "e0"], null]);

    const id = second.events[2]!.id; // older than the endpoint, so never sent by itself
    expect(await resendWebhook(db, w.scope, `evt_${id}`)).toMatchObject({ id, state: "pending", attempts: 0 });
    const seen: string[] = [];
    await dispatchWebhooks(db, { now: new Date(Date.now() + 1000), fetch: status(200, seen) });
    expect(seen).toHaveLength(1);
    expect((await listWebhookDeliveries(db, w.scope, { status: "delivered" })).events.map((e) => e.id)).toEqual([id]);

    await expect(resendWebhook(db, (await merchant()).scope, id)).rejects.toMatchObject({ code: "invalid_request" });
    const stranger = await merchant();
    await setWebhookEndpoint(db, stranger.scope, stranger.url);
    await expect(resendWebhook(db, stranger.scope, id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("in production an endpoint must be public and https, when it is set and when it is called", async () => {
    const w = await merchant();
    const strict = { requireHttps: true, allowPrivate: false };
    for (const url of ["http://93.184.215.14/x", "https://127.0.0.1/x", "https://localhost/x", "https://10.0.0.8/x", "https://169.254.169.254/latest", "https://[::1]/x", "https://[fd00::1]/x"]) {
      await expect(setWebhookEndpoint(db, w.scope, url, strict), url).rejects.toMatchObject({ code: "invalid_request" });
    }
    // Registered while it was allowed (or before its name moved): the delivery refuses.
    let hits = 0;
    const server = createServer((_q, r) => (hits++, r.end("ok"))).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    await setWebhookEndpoint(db, w.scope, `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
    await db.insert(outbox).values({ ...w.scope, eventType: "x", payload: {} });
    expect(await dispatchWebhooks(db, { now: new Date(Date.now() + 1000), policy: strict })).toMatchObject({ failed: 1, delivered: 0 });
    expect(hits).toBe(0);
    expect((await listWebhookDeliveries(db, w.scope)).events[0]!.lastError).toContain("not a public address");
    // The same endpoint works where private addresses are allowed.
    await dispatchWebhooks(db, { now: new Date(Date.now() + 60_000) });
    expect(hits).toBe(1);
    server.close();
  });
});

test("a customer who cancels and resumes from the portal is not affected by any of this", async () => {
  const w = await world();
  const a = await w.subscribe("a", "flat");
  const act = async (action: "cancel" | "resume") => {
    const { url } = await createPortalSession(db, w.scope, { customerId: "a" }, "http://t");
    const id = url.split("/").pop()!;
    const { transaction } = await preparePortalAction(db, w.chains, id, { action, subscriptionId: a.id, wallet: a.wallet });
    await submitPortalAction(db, w.chains, settings, id, chain.walletSign(transaction, a.wallet));
  };
  await act("cancel");
  expect((await sub(a.id)).status).toBe("canceling");
  await act("resume");
  expect(await sub(a.id)).toMatchObject({ status: "active", cancelAt: null });
  const lines = await db.select().from(invoiceLines).where(and(eq(invoiceLines.invoiceId, (await invoicesOf(a.id))[0]!.id)));
  expect(lines).toHaveLength(1);
  await w.consistent();
});
