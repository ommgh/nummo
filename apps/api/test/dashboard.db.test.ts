/** The dashboard's JSON API over HTTP: who may do what, and that nothing crosses organizations or environments. */

import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { feature, plan, type PlanInput, toDocument, usdc } from "@usenummo/config";
import {
  addOrgOwner,
  applyConfig,
  attach,
  check,
  createApiKey,
  createCharge,
  createDb,
  createOrg,
  newId,
  recordPaidTopUp,
  recordPaidUsage,
  reserveIntent,
  runMigrations,
  schema,
  type Scope,
  updateIntent,
  upsertCustomer,
} from "@usenummo/db";
import { settingsFromEnv } from "@usenummo/settlement";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth.ts";

const { db, pool, close } = createDb();
let server: ServerType;
let url: string;

type Person = { id: string; cookie: string };
type Json = Record<string, any>;

const call = async (who: Person | null, method: string, path: string, opts: { body?: unknown; env?: "test" | "live"; headers?: Record<string, string> } = {}) => {
  const res = await fetch(`${url}/dashboard/api${path}`, {
    method,
    headers: {
      ...(who ? { cookie: who.cookie } : {}),
      "x-nummo-env": opts.env ?? "test",
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
};
const refused = (r: { status: number; json: Json }) => [r.status, r.json.error?.code];

async function signUp(name: string) {
  const email = `${name}-${randomBytes(6).toString("hex")}@example.com`;
  const r = await fetch(`${url}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ email, password: "a-long-password", name }),
  });
  expect(r.status).toBe(200);
  return { email, id: ((await r.json()) as { user: { id: string } }).user.id };
}

/** Signing in again picks up the organization joined since. */
async function signIn(p: { email: string; id: string }): Promise<Person> {
  const r = await fetch(`${url}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ email: p.email, password: "a-long-password" }),
  });
  expect(r.status).toBe(200);
  return { id: p.id, cookie: r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

async function org(name: string) {
  const orgId = await createOrg(db, name);
  const p = await signUp("owner");
  await addOrgOwner(db, orgId, p.email);
  return { orgId, owner: await signIn(p), scope: { orgId, env: "test" } as Scope };
}

async function joinAs(orgId: string, role: string) {
  const p = await signUp(role);
  await db.insert(schema.authMembers).values({ id: newId("mem"), organizationId: orgId, userId: p.id, role, createdAt: new Date() });
  return signIn(p);
}

const WALLET = "HspFJvU6QLVsKYsejHc3ccVSS8iXcKK51FobSmLBbKc4";
const features = [
  feature({ id: "messages", type: "metered" }),
  feature({ id: "sso", type: "boolean" }),
  feature({ id: "credits", type: "credit_system", rates: [{ feature: "messages", credits: 2 }] }),
];
const free = plan({ id: "free", version: 1, name: "Free", default: true, items: [{ feature: "sso" }] });
const pro = plan({ id: "pro", version: 1, name: "Pro", price: { amount: usdc("10"), period: "30d" }, items: [{ feature: "sso" }] });
const doc = (plans: PlanInput[] = [free]) =>
  toDocument({
    features,
    plans,
    payTo: WALLET,
    topUps: [{ feature: "credits", price: usdc("1"), per: 100, min: usdc("1"), max: usdc("100") }],
    payPerUse: [{ feature: "messages", price: usdc("0.01") }],
  });

type Paid = { kind: "topup" | "pay_per_use"; protocol: "x402" | "mpp"; wallet: string; amount: bigint; quantity: string };
async function pay(scope: Scope, p: Paid) {
  const signature = `sig_${randomBytes(12).toString("hex")}`;
  const featureId = p.kind === "topup" ? "credits" : "messages";
  const r = await reserveIntent(db, scope, signature, { ...p, customerId: null, featureId, payTo: WALLET });
  if (r.state !== "mine") throw new Error(r.state);
  const { protocol, wallet, amount } = p;
  if (p.kind === "topup") await recordPaidTopUp(db, scope, { protocol, wallet, amount, signature, intentId: r.intent.id, customerId: null, featureId, quantity: p.quantity, issueKey: false });
  else await recordPaidUsage(db, scope, { protocol, wallet, amount, signature, featureId, value: p.quantity, intent: { id: r.intent.id, served: true } });
  return signature;
}

let a: Awaited<ReturnType<typeof org>>;
let b: Awaited<ReturnType<typeof org>>;
let admin: Person;
let member: Person;

beforeAll(async () => {
  await runMigrations(db);
  let app: ReturnType<typeof createApp> | undefined;
  server = serve({ fetch: (req) => app!.fetch(req), port: 0 });
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp(db, { rateLimits: false, settings: { ...settingsFromEnv({}), publicUrl: url }, auth: createAuth(db, { publicUrl: url }) });
  [a, b] = [await org("Acme"), await org("Other")];
  [admin, member] = [await joinAs(a.orgId, "admin"), await joinAs(a.orgId, "member")];
  for (const s of [a.scope, { ...a.scope, env: "live" as const }, b.scope]) await applyConfig(db, s, doc());
  await upsertCustomer(db, a.scope, { id: "team/1", name: "Team One" });
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await close();
});

const WRITES: [string, string, unknown][] = [
  ["PUT", "/webhooks", { url: "https://a.example/hook" }],
  ["DELETE", "/webhooks", {}],
  ["POST", "/webhooks/deliveries/1/resend", {}],
  ["POST", "/customers/team%2F1/spend-keys", {}],
  ["POST", "/spend-keys/ck_x/revoke", {}],
];

describe("access", () => {
  test("every route needs a signed-in member", async () => {
    for (const path of ["/agents", "/spend-keys", "/features", "/webhooks", "/webhooks/secret", "/webhooks/deliveries"]) {
      expect(refused(await call(null, "GET", path)), path).toEqual([401, "unauthorized"]);
    }
    for (const [method, path, body] of WRITES) expect(refused(await call(null, method, path, { body })), path).toEqual([401, "unauthorized"]);
  });

  test("a member reads and cannot write or see secrets", async () => {
    for (const path of ["/agents", "/spend-keys", "/features", "/webhooks", "/webhooks/deliveries", "/overview"]) expect((await call(member, "GET", path)).status, path).toBe(200);
    for (const [method, path, body] of WRITES) expect(refused(await call(member, method, path, { body })), path).toEqual([403, "forbidden"]);
    expect(refused(await call(member, "GET", "/webhooks/secret"))).toEqual([403, "forbidden"]);
  });

  test("a write that is not JSON is refused, so another site's form cannot send it", async () => {
    for (const [method, path] of WRITES) {
      expect(refused(await call(a.owner, method, path)), path).toEqual([400, "invalid_request"]);
      expect(refused(await call(a.owner, method, path, { headers: { "content-type": "text/plain" } })), path).toEqual([400, "invalid_request"]);
    }
  });
});

describe("spend keys", () => {
  const create = (who: Person, body: unknown, customer = "team/1") => call(who, "POST", `/customers/${encodeURIComponent(customer)}/spend-keys`, { body });
  const list = async (who: Person, query = "", env?: "live") => (await call(who, "GET", `/spend-keys${query}`, { env })).json.keys as Json[];

  test("is created with its limits by an admin, shown once, and shows what it spent", async () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const r = await create(admin, { name: "research", features: ["messages"], maxPerRequest: "50", budget: { amount: "1000", window: "day" }, expiresAt, allowOverage: true });
    expect(r.status).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.json).toMatchObject({ customerId: "team/1", name: "research", features: ["messages"], maxPerRequest: "50", budget: { amount: "1000", window: "day", spent: "0" }, expiresAt, allowOverage: true });
    expect(r.json.key).toMatch(/^nummo_ck_test_/);

    await call(a.owner, "POST", "/customers/team%2F1/grant", { body: { featureId: "credits", amount: "100" } });
    expect((await check(db, a.scope, { customerId: "team/1", featureId: "messages", requiredBalance: "5", sendEvent: true, key: r.json.key })).allowed).toBe(true);
    const [k] = await list(member, "?customerId=team%2F1");
    expect(k).toMatchObject({ id: r.json.id, budget: { spent: "10" } });
    expect(JSON.stringify(k)).not.toContain(r.json.key);
  });

  test("refuses bad limits, unknown features and unknown customers", async () => {
    expect(refused(await create(a.owner, { budget: { amount: "10", window: "year" } }))).toEqual([400, "invalid_request"]);
    expect(refused(await create(a.owner, { maxPerRequest: "-1" }))).toEqual([400, "invalid_request"]);
    expect(refused(await create(a.owner, { maxPerRequest: "0" }))).toEqual([400, "invalid_request"]);
    expect(refused(await create(a.owner, { expiresAt: "2020-01-01T00:00:00Z" }))).toEqual([400, "invalid_request"]);
    expect(refused(await create(a.owner, { features: ["nope"] }))).toEqual([404, "feature_not_found"]);
    expect(refused(await create(a.owner, {}, "typo"))).toEqual([404, "customer_not_found"]);
    expect((await call(a.owner, "GET", "/customers?q=typo")).json.total).toBe(0);
  });

  test("stays inside its organization and environment", async () => {
    const { json: key } = await create(a.owner, { name: "scoped" });
    expect((await list(b.owner)).length).toBe(0);
    expect((await list(a.owner, "", "live")).length).toBe(0);
    expect(refused(await create(b.owner, {}))).toEqual([404, "customer_not_found"]);
    const revoke = (who: Person, env?: "live") => call(who, "POST", `/spend-keys/${key.id}/revoke`, { body: {}, env });
    expect(refused(await revoke(b.owner))).toEqual([404, "not_found"]);
    expect(refused(await revoke(a.owner, "live"))).toEqual([404, "not_found"]);
    expect((await list(a.owner)).find((k) => k.id === key.id)!.revokedAt).toBeNull();
    expect((await revoke(admin)).status).toBe(200);
    expect((await list(a.owner)).find((k) => k.id === key.id)!.revokedAt).not.toBeNull();
    await expect(check(db, a.scope, { customerId: "team/1", featureId: "messages", key: key.key })).rejects.toMatchObject({ code: "invalid_key" });
  });

  test("offers the features usage is counted for", async () => {
    expect((await call(member, "GET", "/features")).json.features).toEqual([
      { id: "credits", name: null, type: "credit_system" },
      { id: "messages", name: null, type: "metered" },
    ]);
  });
});

describe("webhooks", () => {
  test("the endpoint is set, changed and removed, and its secret is only given on request", async () => {
    expect((await call(a.owner, "GET", "/webhooks")).json).toEqual({ endpoint: null });
    expect(refused(await call(a.owner, "GET", "/webhooks/secret"))).toEqual([404, "not_found"]);
    const first = await call(a.owner, "PUT", "/webhooks", { body: { url: "https://a.example/hook" } });
    expect(first.json).toEqual({ url: "https://a.example/hook", secret: expect.stringMatching(/^whsec_/) });
    const shown = await call(member, "GET", "/webhooks");
    expect(shown.json.endpoint.url).toBe("https://a.example/hook");
    expect(JSON.stringify(shown.json)).not.toContain("whsec_");
    const secret = await call(admin, "GET", "/webhooks/secret");
    expect(secret.json).toEqual({ secret: first.json.secret });
    expect(secret.headers.get("cache-control")).toBe("no-store");

    // Neither the other environment nor the other organization has one.
    expect((await call(a.owner, "GET", "/webhooks", { env: "live" })).json.endpoint).toBeNull();
    expect((await call(b.owner, "GET", "/webhooks")).json.endpoint).toBeNull();
    expect(refused(await call(b.owner, "GET", "/webhooks/secret"))).toEqual([404, "not_found"]);
    await call(b.owner, "DELETE", "/webhooks", { body: {} });

    const second = await call(a.owner, "PUT", "/webhooks", { body: { url: "https://a.example/v2" } });
    expect(second.json.secret).not.toBe(first.json.secret);
    expect((await call(a.owner, "DELETE", "/webhooks", { body: {} })).json).toEqual({ endpoint: null });
    expect((await call(a.owner, "GET", "/webhooks")).json.endpoint).toBeNull();
    expect(refused(await call(a.owner, "PUT", "/webhooks", { body: { url: "nope" } }))).toEqual([400, "invalid_request"]);
    expect(refused(await call(a.owner, "PUT", "/webhooks", { env: "live", body: { url: "http://a.example" } }))).toEqual([400, "invalid_request"]);
  });

  test("the log pages and filters, and an event is resent by its own organization only", async () => {
    const scope = b.scope;
    const at = new Date();
    const events = await db
      .insert(schema.outbox)
      .values([
        { ...scope, eventType: "e.pending", payload: { n: 1 } },
        { ...scope, eventType: "e.retrying", payload: { n: 2 }, attempts: 2, lastError: "HTTP 500" },
        { ...scope, eventType: "e.delivered", payload: { n: 3 }, attempts: 1, deliveredAt: at },
        { ...scope, eventType: "e.dead", payload: { n: 4 }, attempts: 23, deadAt: at, lastError: "HTTP 404" },
      ])
      .returning({ id: schema.outbox.id });
    const get = async (who: Person, q = "") => (await call(who, "GET", `/webhooks/deliveries${q}`)).json;
    const types = (j: Json) => (j.events as Json[]).map((e) => e.type);
    for (const s of ["pending", "retrying", "delivered", "dead"]) expect(types(await get(b.owner, `?status=${s}`))).toEqual([`e.${s}`]);
    const page = await get(b.owner, "?limit=3");
    expect(types(page)).toEqual(["e.dead", "e.delivered", "e.retrying"]);
    const rest = await get(b.owner, `?limit=3&cursor=${page.nextCursor}`);
    expect([types(rest), rest.nextCursor]).toEqual([["e.pending"], null]);
    expect(refused(await call(b.owner, "GET", "/webhooks/deliveries?status=lost"))).toEqual([400, "invalid_request"]);
    expect(types(await get(a.owner, "?limit=200")).filter((t) => t.startsWith("e."))).toEqual([]);

    const dead = events[3]!.id.toString();
    const resend = (who: Person) => call(who, "POST", `/webhooks/deliveries/${dead}/resend`, { body: {} });
    expect(refused(await resend(b.owner))).toEqual([400, "invalid_request"]); // no endpoint to send to
    await call(b.owner, "PUT", "/webhooks", { body: { url: "https://b.example/hook" } });
    await call(a.owner, "PUT", "/webhooks", { body: { url: "https://a.example/hook" } });
    expect(refused(await resend(a.owner))).toEqual([404, "not_found"]);
    expect((await resend(b.owner)).json).toMatchObject({ id: dead, state: "pending", attempts: 0, lastError: null });
    expect(types(await get(b.owner, "?status=dead"))).toEqual([]);
  });
});

describe("agents", () => {
  test("adds up what agents bought and spent in 30 days, and lists payments left open", async () => {
    const { scope, owner } = await org("Agents");
    await applyConfig(db, scope, doc());
    const empty = (await call(owner, "GET", "/agents")).json;
    expect(empty).toEqual({
      packs: 0,
      packAmount: "0",
      requests: 0,
      requestAmount: "0",
      wallets: 0,
      protocols: [],
      topWallets: [],
      sold: [],
      spent: [],
      unresolved: [],
      forSale: { topUps: ["credits"], payPerUse: ["messages"] },
    });

    const [w1, w2] = ["Wa11etOne", "Wa11etTwo"];
    await pay(scope, { kind: "topup", protocol: "x402", wallet: w1, amount: 5_000_000n, quantity: "500" });
    await pay(scope, { kind: "topup", protocol: "mpp", wallet: w1, amount: 1_250_000n, quantity: "125" });
    await pay(scope, { kind: "pay_per_use", protocol: "x402", wallet: w2, amount: 10_000n, quantity: "1" });
    const old = await pay(scope, { kind: "pay_per_use", protocol: "x402", wallet: w2, amount: 990_000n, quantity: "99" });
    const undone = await pay(scope, { kind: "pay_per_use", protocol: "x402", wallet: w2, amount: 70_000n, quantity: "7" });
    await pool.query("update payments set created_at = now() - interval '31 days' where signature = $1", [old]);
    await pool.query("update payments set status = 'reverted' where signature = $1", [undone]);
    await check(db, scope, { customerId: `wallet:${w1}`, featureId: "messages", requiredBalance: "3", sendEvent: true });
    // Another environment and another organization, to be left out.
    await applyConfig(db, { ...scope, env: "live" }, doc());
    await pay({ ...scope, env: "live" }, { kind: "topup", protocol: "x402", wallet: w1, amount: 9_000_000n, quantity: "900" });
    await pay(b.scope, { kind: "topup", protocol: "x402", wallet: w1, amount: 9_000_000n, quantity: "900" });

    const open = await reserveIntent(db, scope, `h_${newId("x")}`, { kind: "topup", protocol: "x402", customerId: null, featureId: "credits", quantity: "200", amount: 2_000_000n, payTo: WALLET });
    if (open.state === "mine") await updateIntent(db, open.intent.id, { status: "settled", signature: "sigOpen", wallet: w2, error: "timed out" });

    const r = (await call(owner, "GET", "/agents")).json;
    expect(r).toMatchObject({ packs: 2, packAmount: "6.25", requests: 1, requestAmount: "0.01", wallets: 2 });
    expect(r.protocols).toEqual([
      { protocol: "x402", count: 2, amount: "5.01" },
      { protocol: "mpp", count: 1, amount: "1.25" },
    ]);
    expect(r.topWallets).toMatchObject([
      { wallet: w1, customerId: `wallet:${w1}`, packs: 2, requests: 0, amount: "6.25" },
      { wallet: w2, customerId: `wallet:${w2}`, packs: 0, requests: 1, amount: "0.01" },
    ]);
    expect(r.sold).toEqual([{ featureId: "credits", quantity: "625" }]);
    expect(r.spent).toEqual([{ featureId: "credits", quantity: "6", calls: 1 }]);
    expect(r.unresolved).toMatchObject([{ kind: "topup", status: "settled", amount: "2", quantity: "200", wallet: w2, signature: "sigOpen", error: "timed out", inProgress: false }]);
    expect((await call(b.owner, "GET", "/agents")).json.unresolved).toEqual([]);
  });

  test("a manager can check open payments on the spot; a member and another organization cannot", async () => {
    const { scope, owner, orgId } = await org("Reconcile");
    await applyConfig(db, scope, doc());
    const open = await reserveIntent(db, scope, `h_${newId("x")}`, { kind: "topup", protocol: "x402", customerId: null, featureId: "credits", quantity: "200", amount: 2_000_000n, payTo: WALLET });
    if (open.state !== "mine") throw new Error("the intent should be new");
    await updateIntent(db, open.intent.id, { status: "settled", signature: newId("sig"), wallet: "Wa11etR", error: "timed out" });
    await pool.query("update payment_intents set lease_until = now() - interval '1 minute' where id = $1", [open.intent.id]);

    expect((await call(await joinAs(orgId, "member"), "POST", "/agents/reconcile", { body: {} })).status).toBe(403);
    expect((await call(b.owner, "POST", "/agents/reconcile", { body: {} })).json).toEqual({ recorded: 0, failed: 0, unresolved: 0 });
    expect((await call(owner, "POST", "/agents/reconcile", { body: {} })).json).toEqual({ recorded: 1, failed: 0, unresolved: 0 });
    expect((await call(owner, "GET", "/agents")).json).toMatchObject({ packs: 1, packAmount: "2", unresolved: [] });
    expect((await call(owner, "POST", "/agents/reconcile", { body: {} })).json).toEqual({ recorded: 0, failed: 0, unresolved: 0 });
  });
});

describe("autopay, trials and discounts on a customer", () => {
  const metered = plan({ id: "metered", version: 1, name: "Metered", autopay: { cap: usdc("50"), period: "30d" } });
  const sign = (id: string) => pool.query("update subscriptions set subscription_pda = $2, wallet = $3 where id = $1 and subscription_pda is null", [id, `pda_${id}`, WALLET]);

  test("what is left to charge, and the charges, page by page", async () => {
    const { scope, owner } = await org("Autopay");
    for (const s of [scope, { ...scope, env: "live" as const }]) await applyConfig(db, s, doc([free, metered]));
    const at = "/customers/team%2F1";
    const { subscriptionId } = await attach(db, scope, { customerId: "team/1", planId: "metered", skipPayment: true });
    await sign(subscriptionId!);
    for (const [i, amount] of [12_000_000n, 3_500_000n, 1_000_000n].entries()) await createCharge(db, scope, { customerId: "team/1", amount, description: `Job ${i}`, idempotencyKey: `k${i}` });

    expect((await call(owner, "GET", at)).json.customer.subscriptions).toEqual(expect.arrayContaining([expect.objectContaining({ planId: "metered", autopay: true, trial: null, discount: null })]));
    expect((await call(owner, "GET", `${at}/autopay`)).json).toMatchObject({
      customerId: "team/1",
      autopay: { cap: "50", used: "0", queued: "16.5", remaining: "33.5", wallet: { address: WALLET, balance: null } },
    });
    const page = (await call(owner, "GET", `${at}/charges?limit=2`)).json;
    expect(page.charges).toMatchObject([
      { description: "Job 2", amount: "1", status: "queued" },
      { description: "Job 1", amount: "3.5", status: "queued" },
    ]);
    const rest = (await call(owner, "GET", `${at}/charges?limit=2&cursor=${page.nextCursor}`)).json;
    expect(rest).toMatchObject({ charges: [{ description: "Job 0" }], nextCursor: null });

    // Another customer, another environment, another organization, and nobody at all.
    await upsertCustomer(db, scope, { id: "other", name: null });
    expect((await call(owner, "GET", "/customers/other/charges?customerId=team/1")).json.charges).toEqual([]);
    expect((await call(owner, "GET", `${at}/charges`, { env: "live" })).json.charges).toEqual([]);
    expect(refused(await call(owner, "GET", `${at}/autopay`, { env: "live" }))).toEqual([404, "customer_not_found"]);
    expect((await call(b.owner, "GET", `${at}/charges`)).json.charges).toEqual([]);
    expect(refused(await call(b.owner, "GET", `${at}/charges?cursor=${page.nextCursor}`))).toEqual([400, "invalid_request"]);
    expect((await call(null, "GET", `${at}/charges`)).status).toBe(401);
  });

  test("where a trial and a discount stand", async () => {
    const { scope, owner } = await org("Trials");
    await applyConfig(db, scope, doc([free, pro]));
    const { subscriptionId: id } = await attach(db, scope, { customerId: "c", planId: "pro", skipPayment: true });
    const terms = async () => (await call(owner, "GET", "/customers/c")).json.customer.subscriptions.find((s: Json) => s.id === id);
    expect(await terms()).toMatchObject({ autopay: false, trial: null, discount: null });

    // A third of the period is free, and 20% is off: two thirds of 8 USDC.
    const set = (sql: string) => pool.query(`update subscriptions set ${sql} where id = $1`, [id]);
    await set("trial_ends_at = period_anchor + interval '10 days'");
    const code = { code: "LAUNCH20", percentOff: "20", amountOff: null, periods: 3, plans: null };
    await pool.query("insert into discount_redemptions (subscription_id, org_id, env, code, terms, status) values ($1, $2, 'test', 'LAUNCH20', $3, 'redeemed')", [id, scope.orgId, code]);
    const s = await terms();
    expect(s.trial).toMatchObject({ running: true, converted: false, firstCharge: "5.333333" });
    expect(s.discount).toMatchObject({ label: "LAUNCH20, 20% off", periodsLeft: 3 });
    expect(Date.parse(s.discount.endsAt) - Date.parse(s.currentPeriodStart)).toBe(90 * 86_400_000);

    await set("cancel_at = trial_ends_at");
    expect((await terms()).trial).toMatchObject({ running: false, firstCharge: null });
    await set("cancel_at = null, trial_converted_at = now(), period_anchor = period_anchor - interval '95 days', trial_ends_at = trial_ends_at - interval '95 days'");
    expect(await terms()).toMatchObject({ trial: { running: false, converted: true }, discount: { periodsLeft: 0 } });
    await pool.query("update discount_redemptions set terms = $2 where subscription_id = $1", [id, { ...code, periods: "forever" }]);
    expect((await terms()).discount).toMatchObject({ periodsLeft: null, endsAt: null });
    // A checkout that failed gave its use back.
    await pool.query("update discount_redemptions set status = 'released' where subscription_id = $1", [id]);
    expect((await terms()).discount).toBe(null);
  });
});

describe("setup checklist", () => {
  test("follows what the organization has really done, per environment", async () => {
    const { orgId, scope, owner } = await org("Fresh");
    const setup = async (env?: "live") => (await call(owner, "GET", "/overview", { env })).json.setup;
    const none = { key: false, config: false, plan: false, customer: false, payment: false, webhook: false };
    expect(await setup()).toEqual(none);
    await createApiKey(db, orgId, "test");
    await applyConfig(db, scope, { ...doc(), payTo: null });
    expect(await setup()).toEqual({ ...none, key: true, config: true });
    // Nothing paid to publish, and a wallet to be paid at.
    await applyConfig(db, scope, doc());
    expect(await setup()).toEqual({ ...none, key: true, config: true, plan: true });

    await applyConfig(db, scope, doc([free, pro]));
    expect((await setup()).plan).toBe(false);
    await pool.query("update plan_versions set onchain_plan_pda = 'x' where org_id = $1 and plan_id = 'pro'", [orgId]);
    await pay(scope, { kind: "pay_per_use", protocol: "x402", wallet: "Wa11etOne", amount: 10_000n, quantity: "1" });
    expect(await setup()).toEqual({ ...none, key: true, config: true, plan: true, customer: true, payment: true });
    await call(owner, "PUT", "/webhooks", { body: { url: "https://fresh.example/hook" } });
    expect(Object.values(await setup()).every(Boolean)).toBe(true);
    expect(await setup("live")).toEqual(none);
  });
});
