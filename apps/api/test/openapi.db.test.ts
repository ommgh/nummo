import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ConfigInput, toDocument } from "@usenummo/config";
import { createApiKey, createDb, createOrg, runMigrations } from "@usenummo/db";
import { settingsFromEnv } from "@usenummo/settlement";
import { FakeChain } from "@usenummo/solana/testing";
import { createApp } from "../src/app.ts";
import { ROUTES } from "../src/openapi.ts";
import { listQueries } from "../src/queries.ts";
import { schemas } from "../src/schemas.ts";

const { db, close } = createDb();
const url = "https://billing.example.com";
const app = createApp(db, { rateLimits: false, chains: { test: new FakeChain({ now: new Date() }) }, settings: { ...settingsFromEnv({}), publicUrl: url } });
let key: string;

beforeAll(async () => {
  await runMigrations(db);
  key = (await createApiKey(db, await createOrg(db, "openapi test"), "test")).key;
});
afterAll(close);

const call = (method: string, path: string, body?: unknown) =>
  app.request(`/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("/openapi.json", () => {
  test("has every /v1 route, and nothing else", async () => {
    const routes = new Set(app.routes.filter((r) => r.path.startsWith("/v1/") && r.method !== "ALL").map((r) => `${r.method} ${r.path.slice(3)}`));
    expect(Object.keys(ROUTES).sort()).toEqual([...routes].sort());

    const spec = await (await app.request("/openapi.json")).json();
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers).toEqual([{ url }]);
    const operations = Object.entries(spec.paths as Record<string, Record<string, { operationId: string }>>).flatMap(([path, ops]) => Object.entries(ops).map(([m, op]) => ({ route: `${m.toUpperCase()} ${path}`, id: op.operationId })));
    expect(operations.map((o) => o.route).sort()).toEqual([...routes].map((r) => r.replace(" /", " /v1/").replace(/:(\w+)/g, "{$1}")).sort());
    expect(new Set(operations.map((o) => o.id)).size).toBe(operations.length);
    // Every $ref resolves.
    for (const [, name] of JSON.stringify(spec).matchAll(/#\/components\/schemas\/(\w+)/g)) expect(spec.components.schemas).toHaveProperty(name!);
  });

  // The body's key in ROUTES is written by hand; this is what ties it to the schema the route really parses with.
  test.each(Object.entries(ROUTES).filter(([, r]) => r.body && r.body !== "config"))("%s refuses what its schema refuses", async (route, doc) => {
    const schema = schemas[doc.body!];
    const [method, path] = route.split(" ") as [string, string];
    const wrong = Object.fromEntries(Object.keys(schema.shape).map((k) => [k, { not: "this" }]));
    const issues = schema.safeParse(wrong).error!.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    const res = await call(method, path.replace(":version", "1").replace(/:\w+/g, "x"), wrong);
    expect(await res.json()).toEqual({ error: { code: "invalid_request", message: issues } });
  });

  test("lists the query parameters the list routes read", () => {
    const listed = (route: string) => Object.keys(ROUTES[route]!.query!).sort();
    for (const [route, schema] of [["GET /customers", listQueries.customers], ["GET /customers/:id/invoices", listQueries.invoices], ["GET /events", listQueries.events]] as const) {
      expect(listed(route), route).toEqual(Object.keys(schema.shape).sort());
    }
  });

  test("describes what a caller sends, not what the server fills in", async () => {
    const { components } = await (await app.request("/openapi.json")).json();
    expect(components.schemas.TrackRequest.required).toEqual(["customerId", "featureId"]);
    expect(components.schemas.TrackRequest.properties.value.default).toBe("1");
    expect(components.schemas.ConfigRequest.properties.plans.type).toBe("array");
  });
});

describe("the files agents read", () => {
  const read = async (path: string) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    return { text: await res.text(), type: res.headers.get("content-type")! };
  };

  test("name this server and no other", async () => {
    for (const [path, type] of [["/llms.txt", "text/plain"], ["/auth.md", "text/markdown"], ["/skill.md", "text/markdown"]] as const) {
      const f = await read(path);
      expect(f.type).toContain(type);
      expect(f.text).toContain(url);
      const hosts = new Set([...f.text.matchAll(/https?:\/\/[\w.:-]+/g)].map((m) => new URL(m[0].replace(/[.:]$/, "")).host));
      for (const h of hosts) expect(["billing.example.com", "github.com", "app.example.com", "localhost:3000"], `${path}: ${h}`).toContain(h);
    }
  });

  test("llms.txt links to files that exist", async () => {
    const { text } = await read("/llms.txt");
    const paths = [...text.matchAll(/\]\((https:\/\/billing\.example\.com)([^)]+)\)/g)].map((m) => m[2]!);
    expect(paths).toEqual(["/skill.md", "/auth.md", "/openapi.json"]);
    for (const p of paths) await read(p);
  });

  test("the config in skill.md applies, and its next steps answer as it says", async () => {
    const { text } = await read("/skill.md");
    const config = /```ts\n(\/\/ nummo\.config\.ts\n[\s\S]+?)```/.exec(text)![1]!;
    const dir = mkdtempSync(join(import.meta.dirname, ".tmp-"));
    try {
      writeFileSync(join(dir, "nummo.config.ts"), config);
      const mod = (await import(join(dir, "nummo.config.ts"))) as { default: ConfigInput };
      const applied = await call("PUT", "/config", toDocument(mod.default));
      expect(applied.status).toBe(200);
      expect(await (await call("POST", "/check", { customerId: "u", featureId: "message" })).json()).toMatchObject({ allowed: true, available: "100" });
      expect((await (await call("POST", "/attach", { customerId: "u", planId: "pro" })).json()).error.code).toBe("plan_not_published");
      expect(await (await call("POST", "/attach", { customerId: "u", planId: "pro", skipPayment: true })).json()).toMatchObject({ status: "active" });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
