/**
 * Agent credits through the HTTP API and the SDK: buying a pack, spending it
 * with a key or a wallet signature, budgets, and payments that go wrong half way.
 * The payment gate stands in for pay-kit and signs like it does; the RPC node is
 * a local stub. packages/agents/test/pay-kit.db.test.ts runs the real pay-kit.
 */

import { createServer, type Server } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { toDocument, usdc } from "@usenummo/config";
import { AgentPayments, credentialOf, type PaymentGate, signInMessage, type SignInFields } from "@usenummo/agents";
import { createApiKey, createDb, createOrg, listUnresolvedIntents, noteIntentSigned, runMigrations, type Scope } from "@usenummo/db";
import { Nummo, NummoApiError, type PaywallGranted } from "@usenummo/sdk";
import { createApp } from "../src/app.ts";
import { exampleConfig, ledgerDrift } from "../../../packages/db/test/helpers.ts";

const MERCHANT = "HspFJvU6QLVsKYsejHc3ccVSS8iXcKK51FobSmLBbKc4";
const SITE = "https://api.shop.test";
const run = Math.random().toString(36).slice(2, 8);

function base58(bytes: Uint8Array): string {
  let out = "";
  for (let v = BigInt(`0x${Buffer.from(bytes).toString("hex")}`); v > 0n; v /= 58n) out = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(v % 58n)] + out;
  return "1".repeat(bytes.findIndex((b) => b !== 0) < 0 ? bytes.length : bytes.findIndex((b) => b !== 0)) + out;
}

const { db, close } = createDb();

/** A Solana keypair that can sign in. */
function newWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const address = base58(publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  return { address, sign: (text: string) => base58(sign(null, Buffer.from(text), privateKey)) };
}
type Wallet = ReturnType<typeof newWallet>;

let n = 0;
/** A payment header: who pays, a transaction id, and how the gate should treat it. */
function payment(from: { address: string }, how: "ok" | "refused" | "timeout" | "simulation" | "crash" = "ok") {
  const transaction = `tx_${run}_${++n}`;
  payers.set(transaction, from.address);
  return `${from.address}.${transaction}.${how}`;
}
const payers = new Map<string, string>();
const signatureOf = (p: string) => p.split(".")[1]!;

/** Transactions the stub chain knows: true landed, false failed. */
const chain = new Map<string, boolean>();
let settledCount = 0;

/** pay-kit as far as we can see it: checks, then has the puller sign, then sends and waits. */
const gate: PaymentGate = {
  requirePayment: (async (request: Request, resolver: unknown) => {
    const params = (resolver as () => { amount: { amount: string }; payTo: string })();
    const header = request.headers.get("payment-signature");
    const deny = (extra: object) => ({
      status: 402,
      response: Response.json({ accepts: [{ amount: params.amount.amount, payTo: params.payTo }], ...extra }, { status: 402, headers: { "payment-required": "challenge" } }),
    });
    if (!header) return deny({});
    const [payer, transaction, how] = header.split(".") as [string, string, string];
    if (how === "refused") return deny({ code: "payment_invalid" });
    await noteIntentSigned(db, credentialOf({ "payment-signature": header })!.hash, transaction);
    if (how === "simulation") return deny({ code: "invalid_exact_svm_transaction_simulation_failed" });
    if (how === "timeout") return deny({ code: "settlement_pending" });
    if (how === "crash") throw new Error("the process died here");
    await new Promise((r) => setTimeout(r, 20));
    chain.set(transaction, true);
    settledCount++;
    return { status: 200, payment: { payer, protocol: "x402", transaction, settlementHeaders: {} }, settle: async () => ({ "payment-response": `ok:${transaction}` }) };
  }) as unknown as PaymentGate["requirePayment"],
};

const config = {
  ...exampleConfig,
  payTo: MERCHANT,
  // 1 USDC buys 100 credits; a premium message costs 10 of them.
  topUps: [{ feature: "credits", price: usdc("0.01"), min: usdc("1"), max: usdc("50") }],
  payPerUse: [{ feature: "basic_message", price: usdc("0.01") }],
  models: { creditSystem: "credits", creditPrice: usdc("0.01"), prices: { "test-model": { input: usdc("1"), output: usdc("10") } } },
};

let rpc: Server;
let server: ServerType;
let agents: AgentPayments;
let scope: Scope;
let secretKey: string;
let baseUrl: string;
let nummo: Nummo;
let shop: Hono<{ Variables: { nummo: PaywallGranted } }>;

const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

beforeAll(async () => {
  await runMigrations(db);
  rpc = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      if (!raw) return res.end("{}"); // some other program on this machine, looking at open ports
      const { method, params } = JSON.parse(raw) as { method: string; params: [string[] | string] };
      if (method === "getTransaction") {
        const authority = payers.get(params[0] as string);
        return res.end(JSON.stringify({ result: { transaction: { message: { instructions: [{ program: "spl-token", parsed: { type: "transferChecked", info: { authority } } }] } } } }));
      }
      const known = chain.get(params[0][0]!);
      const value = [known === undefined ? null : { err: known ? null : { InstructionError: [] }, confirmationStatus: "confirmed" }];
      res.end(JSON.stringify({ result: { value } }));
    });
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  agents = new AgentPayments(db, { test: gate }, { test: `http://127.0.0.1:${port(rpc)}` });
  server = serve({ fetch: createApp(db, { agents, rateLimits: false }).fetch, port: 0 });
  await new Promise((r) => server.once("listening", r));
  baseUrl = `http://127.0.0.1:${port(server)}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => rpc.close(r));
  await close();
});

beforeEach(async () => {
  scope = { orgId: await createOrg(db, "credits test"), env: "test" };
  secretKey = (await createApiKey(db, scope.orgId, "test")).key;
  nummo = new Nummo({ secretKey, baseUrl });
  await nummo.config.push(toDocument(config));

  // The merchant's app, reached without a network: `shop.request` calls it.
  const opts = { publicUrl: SITE, creditsUrl: "/credits" };
  const identify = (r: Request) => r.headers.get("x-user");
  shop = new Hono();
  shop.post("/credits", nummo.creditStore({ featureId: "credits", identify, publicUrl: SITE }).hono());
  const chat = nummo.paywall({ featureId: "premium_message", identify, ...opts, idempotencyKey: (r) => r.headers.get("x-call-id") ?? undefined });
  shop.post("/chat", chat.hono(), (c) => c.json({ customerId: c.get("nummo").customerId, paid: c.get("nummo").paid, event: c.get("nummo").event?.id }));
  const basic = nummo.paywall({ featureId: "basic_message", identify, ...opts, idempotencyKey: (r) => r.headers.get("x-call-id") ?? undefined });
  shop.post("/basic", basic.hono(), (c) => c.json({ customerId: c.get("nummo").customerId, paid: c.get("nummo").paid, event: c.get("nummo").event?.id }));
});

const post = (path: string, headers: Record<string, string> = {}) => shop.request(`http://internal${path}`, { method: "POST", headers });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const creditsOf = async (customerId: string) => (await nummo.customers.get(customerId)).balances.find((b) => b.featureId === "credits")?.balance;

/** Buy `amount` USDC of credits as a new wallet. */
async function buy(amount = "1", wallet: Wallet = newWallet()) {
  const header = payment(wallet);
  const res = await post(`/credits?amount=${amount}`, { "payment-signature": header });
  const body = (await res.json()) as { key: string; customerId: string; balance: { remaining: string }; purchase: { id: string; status: string } };
  return { wallet, header, res, body, key: body.key, customerId: `wallet:${wallet.address}` };
}

/** What a wallet sends to sign in, with any field changed. */
function signIn(wallet: Wallet, change: Partial<SignInFields> = {}, signature?: string): Record<string, string> {
  const fields: SignInFields = {
    domain: new URL(SITE).host,
    address: wallet.address,
    uri: `${SITE}/chat`,
    version: "1",
    chainId: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    nonce: Math.random().toString(36).slice(2).padEnd(12, "0"),
    issuedAt: new Date().toISOString(),
    ...change,
  };
  const body = { ...fields, type: "ed25519", signatureScheme: "siws", signature: signature ?? wallet.sign(signInMessage(fields)) };
  return { "sign-in-with-x": Buffer.from(JSON.stringify(body)).toString("base64") };
}

describe("buying a credit pack", () => {
  test("a 402 names the price, one payment buys the pack, and the key comes once", async () => {
    const ask = await post("/credits?amount=5");
    expect(ask.status).toBe(402);
    expect(ask.headers.get("payment-required")).toBe("challenge");
    expect(await ask.json()).toEqual({
      accepts: [{ amount: "5", payTo: MERCHANT }],
      topUp: { featureId: "credits", quantity: "500", amount: "5", min: "1", max: "50" },
    });

    const { res, body, wallet, header, customerId } = await buy("5");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("payment-response")).toBe(`ok:${signatureOf(header)}`);
    expect(res.headers.get("x-balance-remaining")).toBe("500");
    expect(body).toEqual({
      purchase: { id: expect.stringMatching(/^pur_/), status: "completed", featureId: "credits", quantity: "500", amount: "5", transaction: signatureOf(header) },
      customerId,
      balance: { featureId: "credits", remaining: "500" },
      key: expect.stringMatching(/^nummo_ck_test_/),
      replayed: false,
    });
    // One paid invoice of kind topup; no plan, so no free credits.
    const customer = await nummo.customers.get(customerId);
    expect(customer.subscriptions).toEqual([]);
    expect(customer.invoices).toMatchObject([{ kind: "topup", status: "paid", total: "5", payments: [{ signature: signatureOf(header) }] }]);

    // Again: the same purchase, no second grant, and nothing the sender could spend.
    const again = await post("/credits?amount=5", { "payment-signature": header });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ purchase: body.purchase, customerId, balance: null, key: null, replayed: true });
    expect(await creditsOf(customerId)).toBe("500");

    // A second pack for the same wallet adds up. It has a working key, so it gets no new one.
    const second = await buy("1", wallet);
    expect(second.body).toMatchObject({ key: null, balance: { remaining: "600" } });
    expect(await ledgerDrift(db, scope)).toEqual([]);
  });

  test("the same payment sent ten times at once grants once and shows one key", async () => {
    const wallet = newWallet();
    const header = payment(wallet);
    const before = settledCount;
    const all = await Promise.all(Array.from({ length: 10 }, () => post("/credits", { "payment-signature": header })));
    const bodies = (await Promise.all(all.map((r) => r.json()))) as { key?: string | null; purchase: { id: string } }[];
    expect(all.every((r) => r.status === 200 || r.status === 202)).toBe(true);
    expect(bodies.filter((b) => b.key)).toHaveLength(1);
    expect(new Set(bodies.map((b) => b.purchase.id)).size).toBe(1);
    expect(settledCount - before).toBe(1);
    expect(await creditsOf(`wallet:${wallet.address}`)).toBe("100");
    expect((await nummo.customers.invoices(`wallet:${wallet.address}`)).invoices).toHaveLength(1);
  });

  test("a named customer gets the credits and no key; a key buys for its own customer", async () => {
    const header = payment(newWallet());
    const named = await post("/credits", { "x-user": "alice", "payment-signature": header });
    expect(await named.json()).toMatchObject({ customerId: "alice", key: null, balance: { remaining: "200" } }); // 100 from the free plan
    // The transaction is public: whoever repeats it learns neither the customer nor the balance.
    expect(await (await post("/credits", { "payment-signature": header })).json()).toMatchObject({ customerId: null, balance: null, key: null, replayed: true });

    const { key, customerId } = await buy();
    const refill = await post("/credits", { ...bearer(key), "x-user": "alice", "payment-signature": payment(newWallet()) });
    expect(await refill.json()).toMatchObject({ customerId, key: null, balance: { remaining: "200" } });
    expect(await creditsOf("alice")).toBe("200");
  });

  test("a wallet with a balance but no working key gets credits without a key", async () => {
    const { wallet, customerId } = await buy();
    const [k] = (await nummo.keys.list({ customerId })).keys;
    await nummo.keys.revoke(k!.id);
    expect((await buy("1", wallet)).body).toMatchObject({ key: null, balance: { remaining: "200" } });
  });

  test("bad amounts are refused before any payment", async () => {
    for (const amount of ["0.5", "51", "abc", "-1", ""]) {
      const before = settledCount;
      const res = await post(`/credits?amount=${amount}`, { "payment-signature": payment(newWallet()) });
      expect([amount, res.status]).toEqual([amount, 400]);
      expect(settledCount).toBe(before);
    }
  });

  test("a payment used for one thing cannot be used for another", async () => {
    const { header } = await buy();
    const res = await post("/basic", { "payment-signature": header });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "payment_already_used" });

    const single = payment(newWallet());
    expect((await post("/basic", { "payment-signature": single })).status).toBe(200);
    const pack = await post("/credits", { "payment-signature": single });
    expect(pack.status).toBe(402);
    expect(await pack.json()).toMatchObject({ code: "payment_already_used" });

    // Nor at another merchant.
    const other = await createOrg(db, "other shop");
    const elsewhere = new Nummo({ secretKey: (await createApiKey(db, other, "test")).key, baseUrl });
    await elsewhere.config.push(toDocument(config));
    const res2 = await elsewhere.creditStore({ featureId: "credits" }).fetch(new Request("http://x/credits", { method: "POST", headers: { "payment-signature": header } }));
    expect(res2.status).toBe(402);
  });
});

describe("spending with a key", () => {
  test("each call shows what is left, and the last 402 says how to buy more", async () => {
    const { key, customerId } = await buy();
    for (let left = 90; left >= 0; left -= 10) {
      const res = await post("/chat", bearer(key));
      expect([res.status, res.headers.get("x-balance-remaining")]).toEqual([200, String(left)]);
    }
    const res = await post("/chat", { "x-api-key": key });
    expect(res.status).toBe(402);
    expect(res.headers.get("x-balance-remaining")).toBe("0");
    // No challenge for a single call: an agent that paid it would leave its key behind.
    expect(res.headers.get("payment-required")).toBeNull();
    expect(await res.json()).toEqual({
      error: { code: "insufficient_balance", message: `not enough premium_message left; buy credits with POST ${SITE}/credits` },
      balance: { featureId: "credits", remaining: "0" },
      topUp: { method: "POST", url: `${SITE}/credits`, featureId: "credits", price: "0.01", per: "1", min: "1", max: "50" },
    });
    // The key outranks whoever the app thinks is asking.
    const { events } = (await (await fetch(`${baseUrl}/v1/events?customerId=${encodeURIComponent(customerId)}`, { headers: bearer(secretKey) })).json()) as { events: { properties: { keyId: string } }[] };
    expect(events).toHaveLength(10);
    expect(new Set(events.map((e) => e.properties.keyId))).toEqual(new Set([(await nummo.keys.list({ customerId })).keys[0]!.id]));
  });

  test("revoked, expired, unknown and other merchants' keys are a 401 with one answer", async () => {
    await nummo.customers.upsert("alice");
    const made = async (p: object = {}) => nummo.keys.create({ customerId: "alice", ...p });
    const revoked = await made();
    await nummo.keys.revoke(revoked.id);
    const expiring = await made({ expiresAt: new Date(Date.now() + 300) });
    expect((await post("/chat", bearer(expiring.key))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 350));

    const foreignOrg = await createOrg(db, "foreign");
    const foreign = new Nummo({ secretKey: (await createApiKey(db, foreignOrg, "test")).key, baseUrl });
    const foreignKey = (await foreign.keys.create({ customerId: "alice" })).key;
    const live = new Nummo({ secretKey: (await createApiKey(db, scope.orgId, "live")).key, baseUrl });
    const liveKey = (await live.keys.create({ customerId: "alice" })).key;

    for (const key of [revoked.key, expiring.key, "nummo_ck_test_madeup", foreignKey, liveKey]) {
      // Even when the app names a customer who could pay, and even with a payment attached.
      for (const extra of [{}, { "payment-signature": payment(newWallet()) }] as Record<string, string>[]) {
        const before = settledCount;
        const res = await post("/chat", { ...bearer(key), "x-user": "alice", ...extra });
        expect(res.status).toBe(401);
        expect((await res.json()).error).toEqual({ code: "invalid_key", message: "this spend key is unknown, revoked or expired" });
        expect(settledCount).toBe(before);
      }
    }
    await expect(foreign.keys.revoke(revoked.id)).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(nummo.track({ customerId: "bob", featureId: "premium_message", key: revoked.key })).rejects.toMatchObject({ code: "invalid_key" });
  });

  test("a retry of the call that used the last credit gets its first answer", async () => {
    const { key, customerId } = await buy();
    await nummo.track({ customerId, featureId: "basic_message", value: 90 });
    const first = await post("/chat", { ...bearer(key), "x-call-id": "call_1" });
    expect([first.status, first.headers.get("x-balance-remaining")]).toEqual([200, "0"]);
    const again = await post("/chat", { ...bearer(key), "x-call-id": "call_1" });
    expect([again.status, again.headers.get("x-balance-remaining")]).toEqual([200, "0"]);
    expect((await again.json()).event).toBe((await first.json()).event);
    expect((await post("/chat", { ...bearer(key), "x-call-id": "call_2" })).status).toBe(402);

    // The same through check, and with a payment attached: the payment is not taken.
    const p = { customerId, featureId: "premium_message", sendEvent: true, idempotencyKey: "call_1" };
    expect(await nummo.check(p)).toMatchObject({ allowed: true, event: { replayed: true } });
    const before = settledCount;
    expect((await post("/chat", { ...bearer(key), "x-call-id": "call_1", "payment-signature": payment(newWallet()) })).status).toBe(200);
    expect(settledCount).toBe(before);
  });
});

describe("limits on a key", () => {
  beforeEach(async () => {
    await nummo.balances.grant({ customerId: "alice", featureId: "credits", amount: 10_000 });
  });

  test("a budget holds under 50 parallel calls", async () => {
    const { id, key } = await nummo.keys.create({ customerId: "alice", budget: { amount: 95, window: "day" } });
    const all = await Promise.all(Array.from({ length: 50 }, () => post("/chat", bearer(key))));
    // 10 credits a call: nine fit in 95.
    expect(all.filter((r) => r.status === 200)).toHaveLength(9);
    const over = all.filter((r) => r.status === 403);
    expect(over).toHaveLength(41);
    const { error } = await over[0]!.json();
    expect(error).toMatchObject({ code: "budget_exceeded", details: { limit: "95", window: "day", spent: "90", requested: "10" } });
    expect(new Date(error.details.resetsAt).getTime()).toBeGreaterThan(Date.now());
    const view = (await nummo.keys.list({ customerId: "alice" })).keys.find((k) => k.id === id)!;
    expect(view).toMatchObject({ budget: { amount: "95", window: "day", spent: "90" }, lastUsedAt: expect.any(String), revokedAt: null });
    expect(await creditsOf("alice")).toBe("10010");
  });

  test("open locks count, and give the budget back when released", async () => {
    const { id: keyId } = await nummo.keys.create({ customerId: "alice", budget: { amount: 100, window: "total" } });
    const lock = (lockId: string, credits: number) =>
      nummo.check({ customerId: "alice", featureId: "basic_message", requiredBalance: credits, keyId, lock: { lockId, expiresAt: Date.now() + 60_000 } });
    expect(await lock("l1", 60)).toMatchObject({ allowed: true });
    await expect(lock("l2", 50)).rejects.toMatchObject({ code: "budget_exceeded", status: 403, details: { spent: "60" } });
    expect(await lock("l3", 40)).toMatchObject({ allowed: true });
    await nummo.balances.finalize({ lockId: "l3", action: "release" });
    await nummo.balances.finalize({ lockId: "l1", action: "confirm", overrideValue: 25 });
    const [k] = (await nummo.keys.list({ customerId: "alice" })).keys;
    expect(k!.budget).toMatchObject({ spent: "25", resetsAt: null });
    await expect(nummo.track({ customerId: "alice", featureId: "basic_message", value: 76, keyId })).rejects.toBeInstanceOf(NummoApiError);
    expect(await nummo.track({ customerId: "alice", featureId: "basic_message", value: 75, keyId })).toMatchObject({ value: "75" });
  });

  test("features and the most per request", async () => {
    const { key } = await nummo.keys.create({ customerId: "alice", features: ["premium_message"], maxPerRequest: 25 });
    expect((await post("/chat", bearer(key))).status).toBe(200);
    const wrong = await post("/basic", bearer(key));
    expect([wrong.status, (await wrong.json()).error.code]).toEqual([403, "forbidden"]);
    await expect(nummo.check({ customerId: "alice", featureId: "premium_message", requiredBalance: 3, key })).rejects.toMatchObject({
      code: "budget_exceeded",
      details: { limit: "25", window: "request", requested: "30" },
    });
    // Naming the credit system allows everything drawn from it.
    const all = await nummo.keys.create({ customerId: "alice", features: ["credits"] });
    expect((await post("/basic", bearer(all.key))).status).toBe(200);
    await expect(nummo.keys.create({ customerId: "alice", features: ["nope"] })).rejects.toMatchObject({ code: "feature_not_found" });
    await expect(nummo.keys.create({ customerId: "alice", maxPerRequest: 0 })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(nummo.keys.create({ customerId: "alice", expiresAt: new Date(0) })).rejects.toMatchObject({ code: "invalid_request" });
  });

  test("model calls: checkTokens asks the key, trackTokens records what was used", async () => {
    // 1M output tokens = 1,000 credits.
    const { id: keyId } = await nummo.keys.create({ customerId: "alice", budget: { amount: 1000, window: "month" } });
    const call = (output: number) => ({ customerId: "alice", model: "test-model", usage: { output }, keyId });
    expect(await nummo.checkTokens(call(900_000))).toMatchObject({ allowed: true });
    await nummo.trackTokens(call(1_100_000)); // the model said more than expected; it still counts
    expect((await nummo.keys.list({ customerId: "alice" })).keys[0]!.budget!.spent).toBe("1100");
    await expect(nummo.checkTokens(call(1))).rejects.toMatchObject({ code: "budget_exceeded" });
  });

  test("a key stops at the balance unless it may run into overage", async () => {
    await nummo.attach({ customerId: "pro", planId: "pro", skipPayment: true });
    await nummo.track({ customerId: "pro", featureId: "basic_message", value: 995 });
    const plain = await nummo.keys.create({ customerId: "pro" });
    const over = await nummo.keys.create({ customerId: "pro", allowOverage: true });
    expect((await post("/chat", bearer(plain.key))).status).toBe(402);
    expect((await post("/chat", bearer(over.key))).status).toBe(200);
  });
});

describe("signing in with a wallet", () => {
  test("a wallet that has paid spends its balance, each signature once", async () => {
    const { wallet, customerId } = await buy();
    const headers = signIn(wallet);
    const res = await post("/chat", headers);
    expect([res.status, res.headers.get("x-balance-remaining")]).toEqual([200, "90"]);
    expect(await res.json()).toMatchObject({ customerId, paid: false });
    const again = await post("/chat", headers);
    expect(again.status).toBe(401);
    expect((await again.json()).error).toMatchObject({ code: "invalid_sign_in", message: expect.stringContaining("nonce has been used") });
    // Used at once, one of them wins.
    const raced = signIn(wallet);
    const all = await Promise.all(Array.from({ length: 5 }, () => post("/chat", raced)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401]);
  });

  test("old, foreign, altered and forged messages are refused", async () => {
    const { wallet } = await buy();
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const bad: [string, Record<string, string>][] = [
      ["issued too long ago", signIn(wallet, { issuedAt: ago(6 * 60_000) })],
      ["issued in the future", signIn(wallet, { issuedAt: ago(-60_000) })],
      ["not a date", signIn(wallet, { issuedAt: "yesterday" })],
      ["expired", signIn(wallet, { expirationTime: ago(1_000) })],
      ["not valid yet", signIn(wallet, { notBefore: ago(-60_000) })],
      ["another domain", signIn(wallet, { domain: "evil.test", uri: "https://evil.test/chat" })],
      ["another uri", signIn(wallet, { uri: "https://evil.test/chat" })],
      ["the Host header's domain", signIn(wallet, { domain: "internal", uri: "http://internal/chat" })],
      ["another network", signIn(wallet, { chainId: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" })],
      ["another wallet's signature", signIn(wallet, {}, newWallet().sign("hello"))],
      ["a line break", signIn(wallet, { statement: "hi\nURI: https://api.shop.test/chat" })],
      // The all-zero key has small order: a signature under it can be made by anyone.
      ["a small-order key", signIn({ address: base58(new Uint8Array(32)), sign: wallet.sign })],
      ["not JSON", { "sign-in-with-x": "???" }],
    ];
    for (const [why, headers] of bad) {
      const res = await post("/chat", headers);
      expect([why, res.status]).toEqual([why, 401]);
      expect((await res.json()).error.code).toBe("invalid_sign_in");
    }
    // Without a configured origin there is nothing safe to compare the domain with.
    const r = await nummo.paywall({ featureId: "premium_message" }).check(new Request(`${SITE}/chat`, { headers: signIn(wallet) }));
    expect(r.ok === false && r.response.status).toBe(401);
  });

  test("a stranger is told how to sign in and where to buy, and signing in creates nobody", async () => {
    const ask = await post("/chat");
    expect(ask.status).toBe(402);
    const challenge = JSON.parse(Buffer.from(ask.headers.get("payment-required")!, "base64").toString());
    const { info, supportedChains } = challenge.extensions["sign-in-with-x"];
    expect(challenge).toMatchObject({ x402Version: 2, accepts: [], resource: { url: `${SITE}/chat` } });
    expect(await ask.json()).toMatchObject({ topUp: { url: `${SITE}/credits` } });

    // A wallet that answers exactly what it was sent is accepted, and has nothing to spend.
    const stranger = newWallet();
    const res = await post("/chat", signIn(stranger, { ...info, chainId: supportedChains[0].chainId }));
    expect(res.status).toBe(402);
    expect((await res.json()).error.code).toBe("insufficient_balance");
    expect((await nummo.customers.list({ search: stranger.address })).total).toBe(0);
  });

  test("a wallet that lost its key signs in at the store for a new one", async () => {
    const { wallet, customerId } = await buy();
    const res = await post("/credits", signIn(wallet, { uri: `${SITE}/credits` }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ customerId, balance: { featureId: "credits", remaining: "100" }, key: expect.stringMatching(/^nummo_ck_test_/) });
    expect((await post("/chat", bearer(body.key))).status).toBe(200);
    expect((await post("/credits", signIn(newWallet(), { uri: `${SITE}/credits` }))).status).toBe(402);
  });
});

describe("payments that go wrong half way", () => {
  const open = () => listUnresolvedIntents(db, scope);

  test("a refused payment leaves nothing behind", async () => {
    expect((await post("/credits", { "payment-signature": payment(newWallet(), "refused") })).status).toBe(402);
    expect(await open()).toEqual([]);
    // One that failed simulation was signed, but never sent: it can be tried again.
    const header = payment(newWallet(), "simulation");
    expect((await post("/credits", { "payment-signature": header })).status).toBe(402);
    expect((await post("/credits", { "payment-signature": header })).status).toBe(402);
    expect(await open()).toEqual([]);
  });

  test("a timed-out purchase is finished by sending it again, and without a key", async () => {
    const wallet = newWallet();
    const header = payment(wallet, "timeout");
    const send = () => post("/credits", { "payment-signature": header });
    const first = await send();
    expect([first.status, first.headers.get("retry-after")]).toEqual([202, "5"]);
    expect(await first.json()).toMatchObject({ purchase: { status: "pending", transaction: signatureOf(header) }, message: expect.stringContaining("do not pay again") });
    expect(await open()).toMatchObject([{ kind: "topup", status: "pending", amount: "1", quantity: "100", signature: signatureOf(header) }]);
    expect((await send()).status).toBe(202); // the chain does not have it yet

    chain.set(signatureOf(header), true);
    const done = await send();
    expect(done.status).toBe(200);
    // Someone else could be sending this by now, so no key: the wallet signs in for one.
    expect(await done.json()).toMatchObject({ purchase: { status: "completed" }, customerId: `wallet:${wallet.address}`, key: null });
    expect(await creditsOf(`wallet:${wallet.address}`)).toBe("100");
    expect(await open()).toEqual([]);
  });

  test("a timed-out call is served once its payment lands, and only once", async () => {
    const wallet = newWallet();
    const header = payment(wallet, "timeout");
    const send = () => post("/basic", { "payment-signature": header, "x-user": "alice" });
    await nummo.track({ customerId: "alice", featureId: "basic_message", value: 100 });
    const first = await send();
    expect([first.status, first.headers.get("retry-after")]).toEqual([409, "5"]);
    expect((await first.json()).error.code).toBe("payment_pending");
    chain.set(signatureOf(header), true);
    const served = await send();
    expect(served.status).toBe(200);
    expect(await served.json()).toMatchObject({ customerId: "alice", paid: true });
    expect((await send()).status).toBe(402);
    expect((await nummo.customers.invoices("alice")).invoices).toHaveLength(1);
  });

  test("a crash after signing is recorded by reconcile, and the buyer still gets the call", async () => {
    const failed = payment(newWallet(), "crash");
    const landed = payment(newWallet(), "crash");
    const pack = payment(newWallet(), "crash");
    for (const [path, header] of [["/basic", failed], ["/basic", landed], ["/credits", pack]] as const) {
      const res = await post(path, { "payment-signature": header, "x-user": "alice" });
      expect([409, 202]).toContain(res.status);
    }
    const { payments } = (await (await fetch(`${baseUrl}/v1/pay/unresolved`, { headers: bearer(secretKey) })).json()) as { payments: { inProgress: boolean }[] };
    expect(payments).toHaveLength(3);
    expect(await agents.reconcile(scope)).toEqual({ recorded: 0, failed: 0, unresolved: 3 });
    chain.set(signatureOf(failed), false).set(signatureOf(landed), true).set(signatureOf(pack), true);
    const res = await fetch(`${baseUrl}/v1/pay/reconcile`, { method: "POST", headers: bearer(secretKey) });
    expect(await res.json()).toEqual({ recorded: 2, failed: 1, unresolved: 0 });
    expect(await open()).toEqual([]);
    expect(await creditsOf("alice")).toBe("200"); // the free plan's 100 and the pack
    // The buyer comes back for what they paid for: served once, then refused.
    const back = () => post("/basic", { "payment-signature": landed, "x-user": "alice" });
    expect((await back()).status).toBe(200);
    expect((await back()).status).toBe(402);
    expect((await nummo.customers.invoices("alice")).invoices).toHaveLength(2);
    expect(await ledgerDrift(db, scope)).toEqual([]);
  });

  test("a second payment under a used idempotency key is still recorded", async () => {
    const [a, b] = [newWallet(), newWallet()];
    const call = (w: Wallet, header = payment(w)) => post("/basic", { "payment-signature": header, "x-call-id": "same" });
    const header = payment(a);
    const first = await call(a, header);
    // The same call and the same payment: the first answer.
    expect((await (await call(a, header)).json()).event).toBe((await first.json()).event);
    // Another payment by the same wallet, reusing the id: new money, so a new invoice.
    expect((await call(a)).status).toBe(200);
    expect((await call(b)).status).toBe(200);
    expect((await nummo.customers.invoices(`wallet:${a.address}`)).invoices).toHaveLength(2);
    expect((await nummo.customers.invoices(`wallet:${b.address}`)).invoices).toHaveLength(1);
  });
});
