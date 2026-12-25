import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createDb, runMigrations } from "@usenummo/db";
import { verifyWebhook } from "@usenummo/sdk";
import { settingsFromEnv } from "@usenummo/settlement";
import { createApp } from "../src/app.ts";

const MAIN = resolve(import.meta.dirname, "../../../packages/cli/src/main.ts");
const { db, close } = createDb();
let server: ServerType;
let url: string;
const dirs: string[] = [];

beforeAll(async () => {
  await runMigrations(db);
  let app: ReturnType<typeof createApp> | undefined;
  server = serve({ fetch: (req) => app!.fetch(req), port: 0 });
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = createApp(db, { rateLimits: false, provision: { enabled: true, limits: false }, settings: { ...settingsFromEnv({}), publicUrl: url } });
});
afterAll(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await new Promise((r) => server.close(r));
  await close();
});

/** A project of its own, inside this package so its config can import @usenummo/config, with its own stored login. */
function project() {
  const cwd = mkdtempSync(join(import.meta.dirname, ".tmp-"));
  dirs.push(cwd);
  const env = { PATH: process.env.PATH, XDG_CONFIG_HOME: join(cwd, "home") };
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) =>
      execFile(process.execPath, [MAIN, ...args], { cwd, env }, (err, stdout, stderr) => done({ code: err ? 1 : 0, out: stdout + stderr })),
    );
  const file = (name: string) => readFileSync(join(cwd, name), "utf8");
  return { cwd, env, run, file, login: () => JSON.parse(file("home/nummo/credentials.json")) as { apiUrl: string; secretKey: string; claimToken: string } };
}

describe("nummo init --agent", () => {
  test("makes an organization, stores the key, writes a config that pushes, and shows no secret", async () => {
    const p = project();
    writeFileSync(join(p.cwd, ".env"), "PORT=3000");
    const init = await p.run("init", "--agent", "--api", `${url}/`, "--name", "CLI app", "--env", ".env");
    expect(init, init.out).toMatchObject({ code: 0 });
    const login = p.login();
    expect(login).toMatchObject({ apiUrl: url, secretKey: expect.stringMatching(/^nummo_sk_test_/), claimToken: expect.stringMatching(/^nummo_claim_/) });
    expect(statSync(join(p.cwd, "home/nummo/credentials.json")).mode & 0o777).toBe(0o600);
    expect(p.file(".env")).toBe(`PORT=3000\nNUMMO_SECRET_KEY=${login.secretKey}\nNUMMO_API_URL=${url}\n`);
    expect(init.out).not.toContain(login.secretKey);
    expect(init.out).not.toContain(login.claimToken);

    const push = await p.run("push", "--yes");
    expect(push.out).toContain("Applied.");

    const claim = await p.run("claim");
    expect(claim.out).toContain(`${url}/claim#nummo_claim_`);
    expect(claim.out).not.toContain(login.claimToken);
  });

  test("does not replace a login, a key in the env file or a config, nor make an organization it cannot store", async () => {
    const p = project();
    writeFileSync(join(p.cwd, "nummo.config.ts"), "// mine\n");
    writeFileSync(join(p.cwd, ".env"), "NUMMO_SECRET_KEY=nummo_sk_test_x\n");
    const taken = await p.run("init", "--agent", "--api", url, "--env", ".env");
    expect(taken).toMatchObject({ code: 1, out: expect.stringContaining("already sets") });
    expect(existsSync(join(p.cwd, "home"))).toBe(false);

    expect((await p.run("init", "--agent", "--api", url)).code).toBe(0);
    expect(p.file("nummo.config.ts")).toBe("// mine\n");
    const { secretKey } = p.login();
    expect(await p.run("init", "--agent", "--api", url)).toMatchObject({ code: 1, out: expect.stringContaining("nummo claim") });
    expect(p.login().secretKey).toBe(secretKey);
  });
});

describe("nummo webhooks listen", () => {
  test("forwards new events once, signed as the dispatcher signs them", async () => {
    const p = project();
    await p.run("init", "--agent", "--api", url);
    await p.run("push", "--yes");
    const { secretKey } = p.login();
    const call = (path: string, body: unknown) =>
      fetch(`${url}/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    await call("/attach", { customerId: "before", planId: "pro", skipPayment: true }); // from before it listens: not sent

    const got: { body: string; signature: string }[] = [];
    const receiver: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        got.push({ body, signature: String(req.headers["x-nummo-signature"]) });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
    const forward = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
    const child = spawn(process.execPath, [MAIN, "webhooks", "listen", "--forward", forward, "--secret", "whsec_test"], { cwd: p.cwd, env: p.env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    try {
      await expect.poll(() => out, { timeout: 15_000 }).toContain("NUMMO_WEBHOOK_SECRET=whsec_test");
      await call("/attach", { customerId: "after", planId: "pro", skipPayment: true });
      const { events } = (await (await fetch(`${url}/v1/webhook/events`, { headers: { authorization: `Bearer ${secretKey}` } })).json()) as { events: { data: { customerId: string } }[] };
      const expected = events.filter((e) => e.data.customerId === "after");
      expect(expected.length).toBeGreaterThan(0);
      expect(events.length).toBeGreaterThan(expected.length);
      await expect.poll(() => got.length, { timeout: 15_000 }).toBe(expected.length);
      await new Promise((r) => setTimeout(r, 2_500)); // another poll sends nothing twice
      expect(got.map((g) => JSON.parse(g.body))).toEqual(expected);
      for (const g of got) expect(await verifyWebhook(g.body, g.signature, "whsec_test")).toBe(true);
    } finally {
      child.kill();
      await new Promise((r) => receiver.close(r));
    }
  });
});
