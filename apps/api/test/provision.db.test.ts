import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { addOrgOwner, createApiKey, createClaimLink, createDb, createOrg, isUnclaimed, kv, memberRole, provisionOrg, runMigrations } from "@usenummo/db";
import { settingsFromEnv } from "@usenummo/settlement";
import { createApp } from "../src/app.ts";
import { createAuth } from "../src/auth.ts";
import { type ProvisionSettings, provisionSettingsFromEnv } from "../src/provision.ts";

const { db, pool, close } = createDb();
const servers: ServerType[] = [];

/** The app needs its own address for claim links and for Better Auth's origin check, so it is made once the port is known. */
async function start(provision: ProvisionSettings) {
  let app: ReturnType<typeof createApp> | undefined;
  const server = serve({ fetch: (req) => app!.fetch(req), port: 0 });
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp(db, { rateLimits: false, provision, settings: { ...settingsFromEnv({}), publicUrl: url }, auth: createAuth(db, { publicUrl: url }) });
  return url;
}

let url: string;
beforeAll(async () => {
  await runMigrations(db);
  await pool.query("delete from kv_store where key like 'agent-provisioned:%'"); // this hour's total from an earlier run
  url = await start({ enabled: true, limits: false });
});
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await close();
});

const post = (to: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(to, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const errorOf = async (r: Response) => [r.status, ((await r.json()) as { error: { code: string } }).error.code];

async function provision(name = "Agent app", base = url) {
  const res = await post(`${base}/agent/provision`, { name });
  expect(res.status).toBe(201);
  return (await res.json()) as { orgId: string; name: string; env: string; secretKey: string; claimToken: string };
}

/** Signs up as the dashboard does and returns the session cookie. */
async function person(name: string) {
  const email = `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await post(`${url}/api/auth/sign-up/email`, { email, password: "a-long-password", name }, { origin: url });
  expect(res.status).toBe(200);
  const { user } = (await res.json()) as { user: { id: string } };
  return { id: user.id, email, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

const tokenOf = (claimUrl: string) => {
  const u = new URL(claimUrl);
  expect(u.pathname + u.search).toBe("/claim"); // the token is in the fragment, so no server log holds it
  return u.hash.slice(1);
};

describe("provisioning without an account", () => {
  test("gives a test key that works at once, and stores neither secret", async () => {
    const res = await post(`${url}/agent/provision`, { name: "  Agent app " });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const p = await res.json();
    expect(p).toMatchObject({ name: "Agent app", env: "test", apiUrl: url, mcpUrl: `${url}/mcp` });
    expect(p.secretKey).toMatch(/^nummo_sk_test_/);
    expect(p.claimToken).toMatch(/^nummo_claim_/);
    expect((await fetch(`${url}/v1/plans`, { headers: bearer(p.secretKey) })).status).toBe(200);

    const { rows } = await pool.query("select key, value from kv_store where value = $1 or key = $2", [p.orgId, `agent-org:${p.orgId}`]);
    expect(rows.length).toBe(2);
    expect(JSON.stringify(rows)).not.toContain(p.claimToken);
  });

  test("refuses a name that is empty, long or not one line, and a body that is not JSON", async () => {
    for (const name of ["", "   ", "x".repeat(81), "two\nlines", "right\u202Eto left"]) expect(await errorOf(await post(`${url}/agent/provision`, { name })), JSON.stringify(name)).toEqual([400, "invalid_request"]);
    expect(await errorOf(await fetch(`${url}/agent/provision`, { method: "POST", body: '{"name":"x"}' }))).toEqual([400, "invalid_request"]);
  });

  test("an unclaimed organization cannot get a live key by any route", async () => {
    const { orgId } = await provision();
    await expect(createApiKey(db, orgId, "live")).rejects.toMatchObject({ code: "forbidden" });
    await expect(createApiKey(db, orgId, "test")).resolves.toBeTruthy();
    // Organizations that people made are not affected.
    await expect(createApiKey(db, await createOrg(db, "Bootstrap"), "live")).resolves.toBeTruthy();
  });

  test("is limited per IP and in total, and can be turned off", async () => {
    const limited = await start({ enabled: true, limits: { perIpPerHour: 2, perHour: 3 } });
    const from = (ip: string) => post(`${limited}/agent/provision`, { name: "x" }, { "x-real-ip": ip });
    expect((await from("203.0.113.1")).status).toBe(201);
    expect((await from("203.0.113.1")).status).toBe(201);
    const third = await from("203.0.113.1");
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await errorOf(third)).toEqual([429, "rate_limited"]);
    expect((await from("203.0.113.2")).status).toBe(201);
    expect((await from("203.0.113.3")).status).toBe(429); // the total
    // The total is in Postgres, so another instance sees it as used up.
    const other = await start({ enabled: true, limits: { perIpPerHour: 2, perHour: 3 } });
    expect((await post(`${other}/agent/provision`, { name: "x" }, { "x-real-ip": "203.0.113.4" })).status).toBe(429);

    const off = await start({ enabled: false, limits: false });
    expect(await errorOf(await post(`${off}/agent/provision`, { name: "x" }))).toEqual([403, "forbidden"]);
  });

  test("settings", () => {
    expect(provisionSettingsFromEnv({})).toEqual({ enabled: true, limits: { perIpPerHour: 5, perHour: 60 } });
    expect(provisionSettingsFromEnv({ NUMMO_PROVISION: "off", NUMMO_RATE_LIMIT: "off" })).toEqual({ enabled: false, limits: false });
    expect(() => provisionSettingsFromEnv({ NUMMO_PROVISION_PER_HOUR: "0" })).toThrow("NUMMO_PROVISION_PER_HOUR");
  });
});

describe("claiming", () => {
  test("a person opens the link, signs in, confirms, and owns it; the key keeps working", async () => {
    const p = await provision("Claimed app");
    const link = await (await post(`${url}/agent/claim-link`, {}, bearer(p.secretKey))).json();
    const token = tokenOf(link.claimUrl);
    expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now());
    expect(await (await post(`${url}/agent/claim/preview`, { token })).json()).toMatchObject({ orgId: p.orgId, name: "Claimed app" });
    expect(await errorOf(await post(`${url}/agent/claim`, { token }))).toEqual([401, "unauthorized"]);

    const ada = await person("ada");
    const claimed = await post(`${url}/agent/claim`, { token }, { cookie: ada.cookie });
    expect(await claimed.json()).toEqual({ orgId: p.orgId, name: "Claimed app" });
    expect(await memberRole(db, ada.id, p.orgId)).toBe("owner");
    expect((await fetch(`${url}/v1/plans`, { headers: bearer(p.secretKey) })).status).toBe(200);

    // The dashboard opens it and makes the live key that was refused before.
    const active = await post(`${url}/api/auth/organization/set-active`, { organizationId: p.orgId }, { cookie: ada.cookie, origin: url });
    expect(active.status).toBe(200);
    const cookie = [ada.cookie, ...active.headers.getSetCookie().map((c) => c.split(";")[0])].join("; ");
    const live = await post(`${url}/dashboard/api/keys`, { env: "live" }, { cookie });
    expect((await live.json()).key).toMatch(/^nummo_sk_live_/);
  });

  test("a claim uses up its token, every other link, and the claim token", async () => {
    const p = await provision();
    const first = tokenOf((await (await post(`${url}/agent/claim-link`, { claimToken: p.claimToken })).json()).claimUrl);
    const second = tokenOf((await (await post(`${url}/agent/claim-link`, {}, bearer(p.secretKey))).json()).claimUrl);
    const [ada, eve] = [await person("ada"), await person("eve")];
    expect((await post(`${url}/agent/claim`, { token: first }, { cookie: ada.cookie })).status).toBe(200);

    expect(await errorOf(await post(`${url}/agent/claim`, { token: first }, { cookie: eve.cookie }))).toEqual([404, "claim_not_found"]);
    for (const token of [second, p.claimToken]) expect(await errorOf(await post(`${url}/agent/claim`, { token }, { cookie: eve.cookie }))).toEqual([409, "already_claimed"]);
    expect(await errorOf(await post(`${url}/agent/claim-link`, {}, bearer(p.secretKey)))).toEqual([409, "already_claimed"]);
    expect(await errorOf(await post(`${url}/agent/claim-link`, { claimToken: p.claimToken }))).toEqual([409, "already_claimed"]);
    expect(await memberRole(db, eve.id, p.orgId)).toBeNull();
  });

  test("of two people claiming at once, one becomes the owner", async () => {
    const p = await provision();
    const people = await Promise.all([person("a"), person("b"), person("c")]);
    const tokens = await Promise.all(people.map(async () => (await createClaimLink(db, { orgId: p.orgId })).token));
    const statuses = await Promise.all(people.map(async (x, i) => (await post(`${url}/agent/claim`, { token: tokens[i] }, { cookie: x.cookie })).status));
    expect(statuses.sort()).toEqual([200, 409, 409]);
    const roles = await Promise.all(people.map((x) => memberRole(db, x.id, p.orgId)));
    expect(roles.filter(Boolean)).toEqual(["owner"]);
  });

  test("a link expires; the claim token still makes another", async () => {
    const p = await provision();
    const old = await createClaimLink(db, { orgId: p.orgId }, new Date(Date.now() - 25 * 3_600_000));
    expect(await errorOf(await post(`${url}/agent/claim/preview`, { token: old.token }))).toEqual([404, "claim_not_found"]);
    await kv.sweep(db);
    expect((await post(`${url}/agent/claim-link`, { claimToken: p.claimToken })).status).toBe(201);
  });

  test("a wrong key or token makes no link, and neither does a key of an organization people made", async () => {
    expect(await errorOf(await post(`${url}/agent/claim-link`, {}, bearer("nummo_sk_test_wrong")))).toEqual([401, "unauthorized"]);
    expect(await errorOf(await post(`${url}/agent/claim-link`, {}))).toEqual([400, "invalid_request"]);
    expect(await errorOf(await post(`${url}/agent/claim-link`, { claimToken: "nummo_claim_wrong" }))).toEqual([404, "claim_not_found"]);
    const key = (await createApiKey(db, await createOrg(db, "Bootstrap"), "test")).key;
    expect(await errorOf(await post(`${url}/agent/claim-link`, {}, bearer(key)))).toEqual([409, "already_claimed"]);
  });

  test("an operator giving it an owner ends the claim too", async () => {
    const { orgId, claimToken } = await provisionOrg(db, "Operator");
    const ada = await person("ada");
    expect(await isUnclaimed(db, orgId)).toBe(true);
    await addOrgOwner(db, orgId, ada.email);
    expect(await isUnclaimed(db, orgId)).toBe(false);
    await expect(createClaimLink(db, { claimToken })).rejects.toMatchObject({ code: "already_claimed" });
  });
});
