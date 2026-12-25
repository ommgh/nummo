/** Autopay charges, discount codes and trials over HTTP. The billing itself is tested in packages/settlement. */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { defineConfig, toDocument, usdc } from "@usenummo/config";
import { clock, createApiKey, createDb, createOrg, runMigrations } from "@usenummo/db";
import { planIdSeed, settingsFromEnv, settleAll } from "@usenummo/settlement";
import { FakeChain } from "@usenummo/solana/testing";
import { Nummo, NummoApiError } from "../../../packages/sdk/src/index.ts";
import { createApp } from "../src/app.ts";
import { ROUTES } from "../src/openapi.ts";
import { listQueries } from "../src/queries.ts";

const { db, close } = createDb();
const chain = new FakeChain({ now: new Date() });
const settings = { ...settingsFromEnv({}), confirmWaitMs: 0, pollMs: 0, publicUrl: "http://nummo.test" };
const app = createApp(db, { rateLimits: false, chains: { test: chain }, settings });
const realNow = clock.now;
let key: string;

const config = defineConfig({
  features: [],
  plans: [
    { id: "tab", version: 1, name: "Tab", autopay: { cap: usdc("100"), period: "30d" } },
    { id: "pro", version: 1, name: "Pro", price: { amount: usdc("30"), period: "30d" }, trial: "10d" },
  ],
  discounts: [{ code: "HALF", percentOff: 50, periods: 3 }],
});

async function http(method: string, path: string, body?: unknown, root = false) {
  const res = await app.request(root ? path : `/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as any };
}
async function pay(checkoutUrl: string, wallet: string) {
  const path = new URL(checkoutUrl).pathname;
  const { json } = await http("POST", `${path}/transaction`, { wallet }, true);
  return http("POST", `${path}/submit`, { signedTransaction: chain.walletSign(json.transaction, wallet) }, true);
}

beforeAll(async () => {
  await runMigrations(db);
  clock.now = () => chain.now();
  const orgId = await createOrg(db, "charges test");
  key = (await createApiKey(db, orgId, "test")).key;
  await http("PUT", "/config", toDocument(config));
  for (const [id, amount] of [["tab", "100"], ["pro", "30"]] as const) {
    const p = chain.createPlan({ owner: "merchant", planId: planIdSeed({ orgId, env: "test" }, id, 1), amount: usdc(amount), periodHours: 720 });
    // The address has to look like one to the schema.
    chain.plans.set(p.address.padEnd(32, "x"), Object.assign(p, { address: p.address.padEnd(32, "x") }));
    expect((await http("POST", `/plans/${id}/versions/1/publish`, { address: p.address })).status).toBe(200);
  }
});
afterEach(() => {
  clock.now = () => chain.now();
});
afterAll(async () => {
  clock.now = realNow;
  await close();
});

describe("charges", () => {
  test("sign, charge, list, void, and read what is left", async () => {
    const wallet = chain.wallet(usdc("60"));
    const { json: attached } = await http("POST", "/attach", { customerId: "a", planId: "tab" });
    expect((await http("GET", "/customers/a/autopay")).json).toEqual({ customerId: "a", autopay: null });
    expect((await pay(attached.checkoutUrl, wallet)).json).toMatchObject({ status: "completed", autopay: true });

    const input = { customerId: "a", amount: "12500000", description: "Invoice 7", idempotencyKey: "inv-7", metadata: { order: "7" } };
    const made = await http("POST", "/charges", input);
    expect(made).toMatchObject({ status: 201, json: { amount: "12.5", status: "queued", metadata: { order: "7" } } });
    expect((await http("POST", "/charges", input)).json.id).toBe(made.json.id);
    expect(await http("POST", "/charges", { ...input, amount: "1" })).toMatchObject({ status: 409, json: { error: { code: "idempotency_conflict" } } });
    expect(await http("POST", "/charges", { ...input, amount: "87500001", idempotencyKey: "x" })).toMatchObject({
      status: 409,
      json: { error: { code: "ceiling_exceeded", details: { remaining: "87.5", queued: "12.5" } } },
    });
    const second = (await http("POST", "/charges", { ...input, amount: "1000000", idempotencyKey: "inv-8" })).json;
    expect((await http("POST", `/charges/${second.id}/void`)).json.status).toBe("voided");
    await settleAll(db, { test: chain }, settings);
    expect((await http("GET", `/charges/${made.json.id}`)).json).toMatchObject({ status: "succeeded", payment: { amount: "12.5" } });
    expect(await http("POST", `/charges/${made.json.id}/void`)).toMatchObject({ status: 409, json: { error: { code: "charge_not_voidable" } } });
    expect((await http("GET", "/charges?customerId=a&status=succeeded")).json).toMatchObject({ charges: [{ id: made.json.id }], nextCursor: null });
    expect((await http("GET", "/charges?status=nope")).status).toBe(400);
    expect((await http("GET", "/charges/ch_nope")).status).toBe(404);
    expect((await http("GET", "/customers/nobody/autopay")).status).toBe(404);
    expect((await http("GET", "/customers/a/autopay")).json.autopay).toMatchObject({
      cap: "100", used: "12.5", queued: "0", remaining: "87.5", wallet: { address: wallet, balance: "47.5", coversQueued: true, coversRemaining: false },
    });
  });

  test("the SDK's charges, autopay and discount methods", async () => {
    const nummo = new Nummo({ secretKey: key, baseUrl: "http://nummo.test", fetch: async (url, init) => app.request(String(url), init) });
    const attached = await nummo.attach({ customerId: "sdk/1", planId: "tab" });
    await pay(attached.checkoutUrl!, chain.wallet(usdc("100")));
    expect((await nummo.customers.autopay("sdk/1")).autopay).toMatchObject({ cap: "100", remaining: "100" });

    const input = { customerId: "sdk/1", amount: usdc("2.5"), description: "Invoice", idempotencyKey: "sdk-1" };
    const made = await nummo.charges.create(input);
    expect(made).toMatchObject({ amount: "2.5", status: "queued", failure: null, payment: null });
    expect(await nummo.charges.create(input)).toEqual(made);
    const over = await nummo.charges.create({ ...input, amount: usdc("98"), idempotencyKey: "sdk-2" }).catch((e: unknown) => e);
    expect(over).toBeInstanceOf(NummoApiError);
    expect(over).toMatchObject({ code: "ceiling_exceeded", details: { remaining: "97.5" } });
    expect(await nummo.charges.list({ customerId: "sdk/1", status: "queued" })).toEqual({ charges: [made], nextCursor: null });
    expect((await nummo.charges.void(made.id)).status).toBe("voided");
    expect((await nummo.charges.get(made.id)).status).toBe("voided");

    expect(await nummo.preview({ customerId: "sdk/1", planId: "tab" })).toMatchObject({ change: "none" });
    const offer = await nummo.attach({ customerId: "sdk/2", planId: "pro", discountCode: "half" });
    expect(offer).toMatchObject({ discount: { code: "HALF", amount: "15", periods: 3 }, trial: { hours: 240, firstCharge: "10" } });
    const [tab] = (await nummo.customers.get("sdk/1")).subscriptions;
    expect(tab).toMatchObject({ planId: "tab", autopay: true, trialEndsAt: null });
  });

  test("the list parameters are the documented ones", () => {
    expect(Object.keys(ROUTES["GET /charges"]!.query!).sort()).toEqual(Object.keys(listQueries.charges.shape).sort());
  });
});

test("a code typed at checkout, with a trial", async () => {
  const { json: a } = await http("POST", "/attach", { customerId: "t", planId: "pro" });
  expect(a.trial).toEqual({ hours: 240, firstCharge: "20" });
  const path = new URL(a.checkoutUrl).pathname;
  expect(await http("POST", `${path}/discount`, { code: "nope" }, true)).toMatchObject({ status: 409, json: { error: { code: "discount_not_available" } } });
  expect((await http("POST", `${path}/discount`, { code: "half" }, true)).json).toMatchObject({ firstCharge: "0", trial: { firstCharge: "10" }, discount: { code: "HALF", amount: "15", periods: 3 } });
  expect((await http("POST", "/preview", { customerId: "t", planId: "pro", discountCode: "HALF" })).json).toMatchObject({ dueNow: "0", trial: { firstCharge: "10" } });
  expect((await pay(a.checkoutUrl, chain.wallet(0n))).json).toMatchObject({ status: "completed" });
});
