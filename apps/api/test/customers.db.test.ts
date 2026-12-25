import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { toDocument, usdc } from "@usenummo/config";
import { applyConfig, createApiKey, createDb, createOrg, createSpendKey, runMigrations, type Scope } from "@usenummo/db";
import { FakeChain } from "@usenummo/solana/testing";
import { exampleConfig, ledgerDrift } from "../../../packages/db/test/helpers.ts";
import { createApp } from "../src/app.ts";

const { db, pool, close } = createDb();
const chain = new FakeChain({ now: new Date() });
const payTo = "11111111111111111111111111111112";
chain.wallet(0n, payTo); // it can receive USDC
const app = createApp(db, { rateLimits: false, chains: { test: chain } });
let scope: Scope;
let key: string;

beforeAll(async () => {
  await runMigrations(db);
  scope = { orgId: await createOrg(db, "customers test"), env: "test" };
  key = (await createApiKey(db, scope.orgId, "test")).key;
  await applyConfig(db, scope, toDocument({ ...exampleConfig, payTo, topUps: [{ feature: "credits", price: usdc("1"), per: 100 }] }));
});
afterAll(close);

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const get = (path: string) => call("GET", `/v1${path}`);

async function pages(path: string, field: string) {
  const seen: string[] = [];
  const sizes: number[] = [];
  let cursor: string | null = "";
  while (cursor !== null) {
    const { status, body } = await get(`${path}${path.includes("?") ? "&" : "?"}cursor=${cursor}`);
    expect(status).toBe(200);
    seen.push(...body[field].map((r: { id: string }) => r.id));
    sizes.push(body[field].length);
    cursor = body.nextCursor;
  }
  return { seen, sizes };
}

describe("list queries", () => {
  test.each([
    ["/events?limit=abc", "limit"],
    ["/events?limit=0", "limit"],
    ["/events?limit=-5", "limit"],
    ["/events?limit=1.5", "limit"],
    ["/events?from=yesterday", "from"],
    ["/events?to=2026-02-30", "to"],
    ["/events?from=2026-02-02&to=2026-02-01", "from"],
    ["/events?cursor=evt_nope", "cursor"],
    ["/events?customerId=%00", "customerId"],
    ["/customers?limit=x", "limit"],
    ["/customers?offset=-1", "offset"],
    ["/customers?offset=99999999999999999999", "offset"],
    ["/customers?search=%00", "search"],
    ["/customers/pager/invoices?limit=x", "limit"],
    ["/customers/pager/invoices?cursor=inv_nope", "cursor"],
  ])("%s is a 400 naming %s", async (path, name) => {
    await call("PUT", "/v1/customers/pager", {});
    const { status, body } = await get(path);
    expect([status, body.error.code]).toEqual([400, "invalid_request"]);
    expect(body.error.message).toMatch(new RegExp(`^${name}\\b`));
  });

  test("the old parameters still work, and a limit above the maximum is lowered", async () => {
    for (const path of ["/events?limit=5000", "/events?limit=", "/events?from=2026-01-01&to=2126-01-01T00:00:00Z&limit=10", "/events?from=2026-01-01T00:00:00%2B02:00", "/customers?limit=5000&offset=0&search=a", "/customers"]) {
      expect((await get(path)).status, path).toBe(200);
    }
  });

  test("a cursor walks every event once, through ties and rows added meanwhile", async () => {
    const at = "2026-03-01T00:00:00.000Z";
    const events = Array.from({ length: 7 }, (_, i) => ({ customerId: "walker", featureId: "basic_message", idempotencyKey: `w${i}`, occurredAt: i < 5 ? at : "2026-03-02T00:00:00.000Z" }));
    const { body } = await call("POST", "/v1/track/batch", { events });
    const first = await get("/events?customerId=walker&limit=3");
    await call("POST", "/v1/track", { customerId: "walker", featureId: "basic_message", idempotencyKey: "late" });
    const rest = [];
    for (let c = first.body.nextCursor; c; ) {
      const page = await get(`/events?customerId=walker&limit=3&cursor=${c}`);
      rest.push(...page.body.events);
      c = page.body.nextCursor;
    }
    const ids = [...first.body.events, ...rest].map((e: { id: string }) => e.id);
    expect(ids).toHaveLength(7);
    expect(new Set(ids)).toEqual(new Set(body.results.map((r: { id: string }) => r.id)));
    expect((await pages("/events?customerId=walker&limit=4", "events")).sizes).toEqual([4, 4]);
  });

  test("a cursor walks invoices, whose times are finer than a JavaScript Date", async () => {
    await pool.query(
      `insert into invoices (id, org_id, env, customer_id, kind, period_start, total, created_at)
       select 'inv_' || $1 || i, $1, 'test', 'pager', 'topup', now(), 1, '2026-01-01'::timestamptz + (i / 2) * interval '1 microsecond'
       from generate_series(1, 9) i`,
      [scope.orgId],
    );
    const { seen, sizes } = await pages("/customers/pager/invoices?limit=4", "invoices");
    expect(sizes).toEqual([4, 4, 1]);
    expect(new Set(seen).size).toBe(9);
    expect((await get("/customers/pager/invoices")).body.invoices).toHaveLength(9);
  });

  test("another organization's cursor is refused", async () => {
    const other = { orgId: await createOrg(db, "other"), env: "test" as const };
    await applyConfig(db, other, toDocument(exampleConfig));
    const otherKey = (await createApiKey(db, other.orgId, "test")).key;
    const headers = { authorization: `Bearer ${otherKey}`, "content-type": "application/json" };
    const { id } = await (await app.request("/v1/track", { method: "POST", headers, body: JSON.stringify({ customerId: "x", featureId: "basic_message" }) })).json();
    expect((await get(`/events?cursor=${id}`)).status).toBe(400);
  });
});

/** Every text or JSON column in the database that contains `needle`, as "table.column". Finds tables added later, too. */
async function mentions(needle: string) {
  const columns = await pool.query<{ t: string; c: string }>(
    "select table_name t, column_name c from information_schema.columns where table_schema = 'public' and data_type in ('text', 'jsonb')",
  );
  const found: string[] = [];
  for (const { t, c } of columns.rows) {
    const r = await pool.query(`select 1 from "${t}" where "${c}"::text like $1 limit 1`, [`%${needle}%`]);
    if (r.rows.length) found.push(`${t}.${c}`);
  }
  return found;
}

describe("DELETE /v1/customers/:id", () => {
  test("erases what identifies the customer everywhere, and keeps the books under a random id", async () => {
    const id = `alice-${scope.orgId}`;
    const secret = `private-${scope.orgId}`;
    await call("PUT", `/v1/customers/${id}`, { name: `Alice ${secret}`, email: `${secret}@example.com` });
    await call("POST", "/v1/track", { customerId: id, featureId: "premium_message", value: "2", idempotencyKey: `${secret}:1`, properties: { prompt: secret } });
    await call("POST", "/v1/check", { customerId: id, featureId: "basic_message", requiredBalance: "5", lock: { lockId: `${secret}-held`, expiresAt: Date.now() + 60_000 } });
    await call("POST", "/v1/check", { customerId: id, featureId: "basic_message", requiredBalance: "5", lock: { lockId: `${secret}-used`, expiresAt: Date.now() + 60_000 } });
    await call("POST", "/v1/balances/finalize", { lockId: `${secret}-used`, action: "confirm" });
    await call("POST", "/v1/portal", { customerId: id, returnUrl: `https://shop.example/${secret}` });
    const { key: spendKey } = await createSpendKey(db, scope, { customerId: id, name: secret });

    await pool.query(
      `insert into invoices (id, org_id, env, customer_id, kind, status, period_start, total, amount_paid, description, metadata, idempotency_key)
       values ($1, $2, 'test', $3, 'charge', 'paid', now(), 1, 1, $4, $5, $4)`,
      [`ch_${scope.orgId}`, scope.orgId, id, `${secret} invoice`, JSON.stringify({ for: secret })],
    );

    // A top-up paid for through the checkout, and another left open with its transaction ready to sign.
    const buy = async () => {
      const t = await call("POST", "/v1/topups", { customerId: id, featureId: "credits", amount: usdc("5").toString(), successUrl: `https://shop.example/${secret}` });
      const path = new URL(t.body.checkoutUrl).pathname;
      const wallet = chain.wallet(usdc("9"));
      const { transaction } = (await call("POST", `${path}/transaction`, { wallet })).body;
      return () => call("POST", `${path}/submit`, { signedTransaction: chain.walletSign(transaction, wallet) });
    };
    expect((await (await buy())()).body.status).toBe("completed");
    const submitLate = await buy();

    const books = (await get(`/customers/${id}/invoices`)).body.invoices;
    const paid = books.find((i: { kind: string }) => i.kind === "topup");
    expect(books).toHaveLength(2);
    expect(await mentions(id)).not.toEqual([]);

    const { status, body } = await call("DELETE", `/v1/customers/${id}`);
    expect(status).toBe(200);
    expect(body).toEqual({ id, deleted: true, anonymizedId: expect.stringMatching(/^deleted_\w{26}$/) });

    expect(await mentions(id)).toEqual([]);
    expect(await mentions(secret)).toEqual([]);
    expect((await get(`/customers/${id}`)).status).toBe(404);
    expect((await call("DELETE", `/v1/customers/${id}`)).status).toBe(404);
    expect(spendKey).toBeTruthy();
    expect((await pool.query("select 1 from spend_keys where customer_id = $1", [body.anonymizedId])).rows).toEqual([]);

    // The money and the usage are still there, and still add up.
    const kept = (await get(`/customers/${body.anonymizedId}`)).body;
    expect(kept).toMatchObject({ name: null, email: null });
    expect(kept.subscriptions.map((s: { status: string; endedReason: string }) => [s.status, s.endedReason])).toEqual([["ended", "customer_deleted"]]);
    expect((await get(`/customers/${body.anonymizedId}/invoices`)).body.invoices).toEqual(books);
    const events = (await get(`/events?customerId=${body.anonymizedId}`)).body.events;
    expect(events.map((e: { value: string; properties: unknown; idempotencyKey: unknown }) => [e.value, e.properties, e.idempotencyKey]).sort()).toEqual([["2", null, null], ["5", null, null]]);
    expect(await ledgerDrift(db, scope)).toEqual([]);

    // A checkout that was open cannot be paid any more, and the id starts over as a new customer.
    expect((await submitLate()).body.error.code).toBe("checkout_closed");
    expect((await call("POST", "/v1/check", { customerId: id, featureId: "basic_message" })).body.balances[0].balance).toBe("100");
  });

  test("is refused, changing nothing, while a paid subscription is live", async () => {
    await call("PUT", "/v1/customers/payer", { name: "Payer" });
    await call("POST", "/v1/attach", { customerId: "payer", planId: "pro", skipPayment: true });
    const sub = (await get("/customers/payer")).body.subscriptions.find((s: { planId: string }) => s.planId === "pro");
    for (const live of ["active", "past_due", "canceling"]) {
      await pool.query("update subscriptions set status = $1 where id = $2", [live, sub.id]);
      const { status, body } = await call("DELETE", "/v1/customers/payer");
      expect([status, body.error.code, body.error.details]).toEqual([409, "customer_delete_blocked", { reason: "paid_subscription", subscriptionIds: [sub.id] }]);
    }
    expect((await get("/customers/payer")).body.name).toBe("Payer");
    await pool.query("update subscriptions set status = 'ended' where id = $1", [sub.id]);
    expect((await call("DELETE", "/v1/customers/payer")).status).toBe(200);
  });

  test("is refused while a payment is in flight", async () => {
    await call("PUT", "/v1/customers/flying", {});
    await pool.query("insert into checkout_sessions (id, org_id, env, customer_id, kind, status, amount, expires_at) values ('cs_' || $1, $1, 'test', 'flying', 'topup', 'submitted', 1, now())", [scope.orgId]);
    const { status, body } = await call("DELETE", "/v1/customers/flying");
    expect([status, body.error.details]).toEqual([409, { reason: "payment_in_flight" }]);
  });

  test("touches no other customer, organization or environment", async () => {
    await call("PUT", "/v1/customers/twin", { name: "Twin" });
    const live = (await createApiKey(db, scope.orgId, "live")).key;
    const asLive = { authorization: `Bearer ${live}`, "content-type": "application/json" };
    await app.request("/v1/customers/twin", { method: "PUT", headers: asLive, body: JSON.stringify({ name: "Live twin" }) });
    expect((await call("DELETE", "/v1/customers/twin")).status).toBe(200);
    expect((await (await app.request("/v1/customers/twin", { headers: asLive })).json()).name).toBe("Live twin");
  });
});
