import { Hono } from "hono";
import { expect, test } from "vitest";
import { NummoError } from "@usenummo/db";
import { createLogger, describeError, redact, requestLog } from "../src/logging.ts";

function setup(json = true) {
  const lines: string[] = [];
  const log = createLogger({ json, write: (l) => void lines.push(l) });
  const app = new Hono<{ Variables: { scope: { orgId: string; env: string } } }>();
  app.use("*", requestLog(log));
  app.onError((e, c) => (e instanceof NummoError ? c.json({ code: e.code }, e.status as 400) : c.json({}, 500)));
  app.use("/v1/*", async (c, next) => {
    if (!c.req.header("authorization")) throw new NummoError("unauthorized", "no key");
    c.set("scope", { orgId: "org_1", env: "test" });
    await next();
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/checkout/:id", (c) => c.text("page"));
  app.post("/v1/track/:id", (c) => c.json({ ok: true }));
  app.get("/v1/raw", () => new Response("raw"));
  app.post("/v1/boom", () => {
    throw Object.assign(new Error('Failed query: insert into customers values ($1)\nparams: alice@example.com,top secret'), {
      cause: Object.assign(new Error("duplicate key"), { code: "23505", detail: "Key (email)=(alice@example.com) already exists.", constraint: "customers_pk" }),
    });
  });
  app.get("*", (_c, next) => next()); // the web app's catch-all, which matches everything
  return { app, lines, parsed: () => lines.map((l) => JSON.parse(l)) };
}

const KEY = "Bearer nummo_sk_test_abcdefghijklmnop";

test("one line per request: id, time, method, route pattern, status, duration and org; nothing the caller sent", async () => {
  const { app, lines, parsed } = setup();
  const res = await app.request("/v1/track/cus_private?note=private", { method: "POST", headers: { authorization: KEY }, body: '{"private":1}' });
  const id = res.headers.get("x-request-id")!;
  expect(id).toMatch(/^req_\w{20,}$/);
  const [line] = parsed();
  expect(line).toEqual({ time: expect.stringMatching(/^\d{4}-.*Z$/), level: "info", msg: "request", requestId: id, method: "POST", route: "/v1/track/:id", status: 200, ms: expect.any(Number), org: "org_1", env: "test" });
  expect(lines.join()).not.toMatch(/private|nummo_sk/);
});

test("keeps a sane X-Request-Id and replaces any other, on every kind of response", async () => {
  const { app } = setup();
  const idFor = async (path: string, id?: string) => (await app.request(path, { headers: { authorization: KEY, ...(id ? { "x-request-id": id } : {}) } })).headers.get("x-request-id");
  for (const path of ["/health", "/v1/raw", "/nowhere"]) expect(await idFor(path, "4bf92f35-77b3.4da6")).toBe("4bf92f35-77b3.4da6");
  for (const bad of ["a b", '"},{"level":"error', "x".repeat(129), "-dash"]) expect(await idFor("/health", bad)).toMatch(/^req_/);
});

test("a refused request is logged under the route it was for, and a checkout's id is not logged", async () => {
  const { app, lines, parsed } = setup();
  await app.request("/v1/track/x", { method: "POST" });
  await app.request("/checkout/cs_only_credential");
  expect(parsed().map((l) => [l.route, l.status, l.org])).toEqual([["/v1/track/:id", 401, undefined], ["/checkout/:id", 200, undefined]]);
  expect(lines.join()).not.toContain("cs_only_credential");
});

test("an unexpected error is logged with the same id and without the query's parameters", async () => {
  const { app, lines, parsed } = setup();
  await app.request("/v1/boom", { method: "POST", headers: { authorization: KEY, "x-request-id": "abc" } });
  const [error, request] = parsed();
  expect([error.level, error.requestId, request.status, request.requestId]).toEqual(["error", "abc", 500, "abc"]);
  expect(error.error).toMatchObject({ message: "Failed query: insert into customers values ($1)", cause: { code: "23505", constraint: "customers_pk" } });
  expect(error.error.stack[0]).toMatch(/^at /);
  expect(lines.join()).not.toMatch(/alice|top secret/);
});

test("health checks that pass are not logged, and development logs are plain text", async () => {
  const { app, lines } = setup(false);
  await app.request("/health");
  await app.request("/checkout/x", { headers: { "x-request-id": "abc" } });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^[\d:.]{12} request requestId=abc method=GET route=\/checkout\/:id status=200 ms=[\d.]+$/);
});

test("secrets in an error's text are redacted, and ordinary words are not", () => {
  for (const s of ["nummo_sk_live_abc-DEF_1", "nummo_ck_test_abc", "whsec_abc", KEY, "alice@example.com"]) expect(redact(`x ${s} y`)).toBe("x [redacted] y");
  expect(redact("connect postgres://nummo:hunter2@db:5432/nummo")).toBe("connect postgres://nummo:[redacted]@db:5432/nummo");
  for (const s of ["payment failed for basic message", "connect ECONNREFUSED 127.0.0.1:5432"]) expect(redact(s)).toBe(s);
  expect(describeError("nummo_sk_test_x")).toBe("[redacted]");
});
