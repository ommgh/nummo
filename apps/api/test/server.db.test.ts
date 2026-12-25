import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { toDocument } from "@usenummo/config";
import { applyConfig, createApiKey, createDb, createOrg, runMigrations, type Scope } from "@usenummo/db";
import { exampleConfig } from "../../../packages/db/test/helpers.ts";

const { db, pool, close } = createDb();
const script = fileURLToPath(new URL("../src/server.ts", import.meta.url));
let key: string;
let scope: Scope;
let child: ChildProcess | undefined;

beforeAll(async () => {
  await runMigrations(db);
  scope = { orgId: await createOrg(db, "server test"), env: "test" };
  key = (await createApiKey(db, scope.orgId, "test")).key;
  await applyConfig(db, scope, toDocument(exampleConfig));
});
afterEach(() => void child?.kill("SIGKILL"));
afterAll(close);

/** The server as it runs in the image: its own process, production settings, and nothing from this machine's environment. */
async function start(env: Record<string, string> = {}) {
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  let out = "";
  child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, NODE_ENV: "production", BETTER_AUTH_SECRET: "x".repeat(32), NUMMO_PUBLIC_URL: "http://localhost:8787", PORT: String(port), ...env } });
  const exited = once(child, "exit").then(([code]) => code as number);
  const until = async (text: string) => {
    for (let i = 0; i < 200 && !out.includes(text); i++) await new Promise((r) => setTimeout(r, 50));
    expect(out).toContain(text);
  };
  for (const s of [child.stdout!, child.stderr!]) s.on("data", (d) => (out += d));
  return { url: `http://127.0.0.1:${port}`, exited, until, output: () => out, signal: (s: NodeJS.Signals) => child!.kill(s) };
}

/** A request that waits for the customer's row lock, held here until `release`. */
async function slowRequest(url: string, customerId: string) {
  await pool.query("insert into customers (org_id, env, id) values ($1, 'test', $2)", [scope.orgId, customerId]);
  const holder = await pool.connect();
  await holder.query("begin");
  await holder.query("select 1 from customers where org_id = $1 and id = $2 for update", [scope.orgId, customerId]);
  const response = fetch(`${url}/v1/track`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customerId, featureId: "basic_message" }) });
  response.catch(() => {});
  for (let waiting = 0; !waiting; await new Promise((r) => setTimeout(r, 25))) {
    waiting = (await pool.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%for update%'")).rowCount ?? 0;
  }
  return { response, release: async () => (await holder.query("rollback"), holder.release()) };
}

test.each(["SIGTERM", "SIGINT"] as const)("%s refuses new connections, finishes the request in progress and exits 0", async (signal) => {
  const s = await start();
  await s.until("listening");
  const slow = await slowRequest(s.url, `slow-${signal}`);
  s.signal(signal);
  await s.until("finishing the requests in progress");
  await expect(fetch(`${s.url}/health`)).rejects.toThrow();
  await slow.release();
  expect((await slow.response).status).toBe(200);
  expect(await s.exited).toBe(0);
  const lines = s.output().trim().split("\n").map((l) => JSON.parse(l)); // every line is JSON
  expect(lines.find((l) => l.route === "/v1/track")).toMatchObject({ status: 200, org: scope.orgId, requestId: (await slow.response).headers.get("x-request-id") });
  expect(s.output()).not.toContain(key);
});

test("a request that does not finish is cut off after the timeout", async () => {
  const s = await start({ NUMMO_SHUTDOWN_TIMEOUT: "300ms" });
  await s.until("listening");
  const slow = await slowRequest(s.url, "stuck");
  s.signal("SIGTERM");
  expect(await s.exited).toBe(1);
  await expect(slow.response).rejects.toThrow();
  expect(s.output()).toContain("they were cut off");
  await slow.release();
});

test.each([
  [{ BETTER_AUTH_SECRET: "" }, ["BETTER_AUTH_SECRET"]],
  [{ NUMMO_PUBLIC_URL: "" }, ["NUMMO_PUBLIC_URL"]],
  [{ BETTER_AUTH_SECRET: "", NUMMO_PUBLIC_URL: "" }, ["BETTER_AUTH_SECRET", "NUMMO_PUBLIC_URL"]],
])("production with %o stops at once, with one clear line for each missing setting", async (env, names) => {
  const s = await start(env);
  expect(await s.exited).toBe(1);
  const lines = s.output().trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => [l.level, l.msg.split(" is required")[0]])).toEqual(names.map((n) => ["error", n]));
});
