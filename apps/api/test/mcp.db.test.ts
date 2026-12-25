import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { toDocument, validateDocument } from "@usenummo/config";
import { applyConfig, createApiKey, createDb, createOrg, listCustomers, runMigrations } from "@usenummo/db";
import { settingsFromEnv } from "@usenummo/settlement";
import { FakeChain } from "@usenummo/solana/testing";
import { createApp } from "../src/app.ts";
import { TOOLS } from "../src/mcp.ts";
import { exampleConfig } from "../../../packages/db/test/helpers.ts";

const { db, close } = createDb();
let server: ServerType;
let base: string;
const clients: Client[] = [];
const READING = ["get_pricing_config", "list_plans", "list_customers", "get_customer", "check", "preview_plan_change", "list_events", "get_autopay", "list_charges", "verify"];
const config = {
  ...toDocument({ ...exampleConfig, topUps: [{ feature: "credits", price: 1_000_000n, per: 100 }], payPerUse: [{ feature: "basic_message", price: 1_000n }] }),
  payTo: "So11111111111111111111111111111111111111112",
};

beforeAll(async () => {
  await runMigrations(db);
  let app: ReturnType<typeof createApp> | undefined;
  server = serve({ fetch: (req) => app!.fetch(req), port: 0 });
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const chains = { test: new FakeChain({ now: new Date() }) };
  app = createApp(db, { rateLimits: false, chains, settings: { ...settingsFromEnv({}), publicUrl: base } });
});
afterAll(async () => {
  for (const c of clients) await c.close();
  await new Promise((r) => server.close(r));
  await close();
});

async function merchant(env: "test" | "live" = "test") {
  const scope = { orgId: await createOrg(db, "mcp test"), env };
  return { scope, key: (await createApiKey(db, scope.orgId, env)).key };
}

/** The official client, over HTTP, as an agent's host would connect. */
async function connect(key: string, opts: { query?: string; headers?: Record<string, string> } = {}) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp${opts.query ?? ""}`), { requestInit: { headers: { authorization: `Bearer ${key}`, ...opts.headers } } }));
  clients.push(client);
  const names = async () => (await client.listTools()).tools.map((t) => t.name);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0]!.text;
    return { failed: r.isError === true, text, json: text.startsWith("{") ? JSON.parse(text) : null };
  };
  return { client, names, call };
}

describe("MCP server", () => {
  test("an agent sets up pricing and runs a customer through it", async () => {
    const { key } = await merchant();
    const { call, client } = await connect(key);
    expect(client.getInstructions()).toContain(`${base}/skill.md`);

    // A dry run by default: it says what would change and changes nothing.
    const dry = await call("apply_pricing_config", { config });
    expect(dry.json).toMatchObject({ dryRun: true });
    expect((await call("get_pricing_config")).json.features).toEqual([]);
    expect((await call("apply_pricing_config", { config, dryRun: false })).json.dryRun).toBe(false);
    expect((await call("list_plans")).json.versions.map((v: { planId: string }) => v.planId)).toEqual(["free", "pro"]);

    expect((await call("track", { customerId: "ada", featureId: "premium_message", value: "2", idempotencyKey: "r1" })).json).toMatchObject({ deducted: [{ featureId: "credits", amount: "20" }] });
    expect((await call("check", { customerId: "ada", featureId: "premium_message" })).json).toMatchObject({ allowed: true, available: "8" });
    expect((await call("grant_balance", { customerId: "ada", featureId: "credits", amount: "50" })).json).toMatchObject({ amount: "50" });
    expect((await call("get_customer", { customerId: "ada" })).json.balances[0].balance).toBe("130");
    expect((await call("list_customers", { search: "ad" })).json).toMatchObject({ total: 1, customers: [{ id: "ada" }] });
    expect((await call("list_events", { customerId: "ada" })).json.events).toHaveLength(1);

    expect((await call("preview_plan_change", { customerId: "ada", planId: "pro" })).json).toMatchObject({ change: "new", dueNow: "20", signatureRequired: true });
    expect(await call("attach_plan", { customerId: "ada", planId: "pro" })).toMatchObject({ failed: true, json: { error: { code: "plan_not_published" } } });
    expect((await call("attach_plan", { customerId: "ada", planId: "pro", skipPayment: true })).json.status).toBe("active");
    expect((await call("create_portal_link", { customerId: "ada" })).json.url).toContain(`${base}/portal/`);
    expect((await call("create_topup_link", { customerId: "ada", featureId: "credits", amount: "5000000" })).json).toMatchObject({ quantity: "500", checkoutUrl: expect.stringContaining(`${base}/checkout/`) });
    expect((await call("verify")).json).toMatchObject({ network: "fake" });
  });

  test("the config read back is accepted and changes nothing", async () => {
    const { key, scope } = await merchant();
    await applyConfig(db, scope, config);
    // A second version, and one plan dropped from the document: v1 stays in force without being listed.
    const pro = config.plans.find((p) => p.id === "pro")!;
    await applyConfig(db, scope, { ...config, plans: [config.plans[0], { ...pro, version: 2, price: { ...pro.price!, amount: "30000000" } }] });
    const { call } = await connect(key);
    const read = (await call("get_pricing_config")).json;
    expect(validateDocument(read)).toEqual(read);
    expect(read.plans.map((p: { id: string; version: number }) => `${p.id}@${p.version}`)).toEqual(["free@1", "pro@2"]);
    expect(read).toMatchObject({ payTo: config.payTo, topUps: config.topUps, payPerUse: config.payPerUse });
    const again = (await call("apply_pricing_config", { config: read })).json;
    expect(again.changes.filter((c: { action: string }) => c.action !== "unchanged")).toEqual([]);
  });

  test("every tool is described, and annotated for what it does", async () => {
    const { key } = await merchant();
    const { tools } = await (await connect(key)).client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const t of tools) {
      expect(t.description!.length, t.name).toBeGreaterThan(60);
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.annotations!.readOnlyHint, t.name).toBe(READING.includes(t.name));
    }
    const destructive = tools.filter((t) => t.annotations!.destructiveHint).map((t) => t.name);
    expect(destructive).toEqual(["apply_pricing_config", "track", "attach_plan", "create_charge", "void_charge", "grant_balance"]);
  });

  test("read-only by query or header leaves only the reading tools, and they write nothing", async () => {
    const { key, scope } = await merchant();
    await applyConfig(db, scope, config);
    for (const opts of [{ query: "?readonly=true" }, { headers: { "x-nummo-read-only": "true" } }, { query: "?readonly=" }]) {
      const c = await connect(key, opts);
      expect(await c.names()).toEqual(READING);
      expect((await c.call("track", { customerId: "x", featureId: "basic_message" })).failed).toBe(true);
    }
    // check and preview create a customer over REST; here they must not.
    const c = await connect(key);
    for (const [name, args] of [["check", { featureId: "basic_message" }], ["preview_plan_change", { planId: "pro" }]] as const) {
      expect((await c.call(name, { customerId: "nobody", ...args })).json.error.code).toBe("customer_not_found");
    }
    expect((await listCustomers(db, scope)).total).toBe(0);
    expect(await (await connect(key, { query: "?readonly=false" })).names()).toContain("track");
  });

  test("a live key reads, and writes only after an explicit opt-in", async () => {
    const { key } = await merchant("live");
    const reading = await connect(key);
    expect(await reading.names()).toEqual(READING);
    expect(reading.client.getInstructions()).toContain("X-Nummo-Live-Writes");
    expect((await reading.call("grant_balance", { customerId: "x", featureId: "credits", amount: "1" })).failed).toBe(true);
    for (const opts of [{ headers: { "x-nummo-live-writes": "true" } }, { query: "?live_writes=true" }]) expect(await (await connect(key, opts)).names()).toHaveLength(TOOLS.length);
    expect(await (await connect(key, { query: "?live_writes=true&readonly=true" })).names()).toEqual(READING);
    expect(await (await connect(key, { query: "?live_writes=maybe" })).names()).toEqual(READING);
  });

  test("bad input and refusals are tool errors that say why", async () => {
    const { key } = await merchant();
    const { call } = await connect(key);
    expect(await call("track", { customerId: "ada", featureId: "x", value: "-1" })).toMatchObject({ failed: true, text: expect.stringContaining("non-negative decimal") });
    expect((await call("check", { customerId: "ada", featureId: "x" })).json.error.message).toContain("creates one");
    expect(await call("apply_pricing_config", { config: { ...config, features: [] } })).toMatchObject({ failed: true, json: { error: { code: "invalid_config" } } });
  });
});

describe("MCP over HTTP", () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const post = (body: unknown, headers: Record<string, string>) =>
    fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

  test("needs a valid key", async () => {
    for (const headers of [{}, { authorization: "Bearer nummo_sk_test_wrong" }] as Record<string, string>[]) {
      const res = await post(list, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer realm="nummo"');
    }
  });

  test("answers one message at a time, POST only, and not to other sites' pages", async () => {
    const authorization = `Bearer ${(await merchant()).key}`;
    const ok = await post(list, { authorization });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("www-authenticate")).toBeNull();
    expect((await post([list, list], { authorization })).status).toBe(400);
    expect((await post(list, { authorization, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ ...list, params: { pad: "x".repeat(1024 * 1024) } }, { authorization })).status).toBe(413);
    expect((await fetch(`${base}/mcp`, { headers: { authorization } })).status).toBe(405);
  });

  test("spends the key's rate limit", async () => {
    const never = 1e-9;
    const rule = { perSecond: never, burst: 2 };
    const app = createApp(db, { rateLimits: { api: rule, badKey: rule, public: rule, chain: rule, dashboard: rule }, settings: settingsFromEnv({}) });
    const authorization = `Bearer ${(await merchant()).key}`;
    const status = async () =>
      (await app.request("/mcp", { method: "POST", headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(list) })).status;
    expect([await status(), await status(), await status()]).toEqual([200, 200, 429]);
  });
});
