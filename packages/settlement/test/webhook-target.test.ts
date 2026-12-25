import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { checkWebhookUrl, isPublicAddress, postWebhook, webhookPolicy } from "../src/index.ts";

const strict = { requireHttps: true, allowPrivate: false };
const open = { requireHttps: false, allowPrivate: true };

let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
});
async function listen(handler: Parameters<typeof createServer>[1]) {
  server = createServer(handler).listen(0, "127.0.0.1");
  await new Promise((r) => server!.once("listening", r));
  return (server.address() as AddressInfo).port;
}
const send = { headers: { "content-type": "application/json" }, body: "{}", timeoutMs: 2_000 };

test("which addresses are public", () => {
  for (const a of ["1.1.1.1", "93.184.215.14", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) expect(isPublicAddress(a), a).toBe(true);
  for (const a of [
    "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.100.100.200", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd00:ec2::254", "fc00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "ff02::1", "not an address",
  ]) {
    expect(isPublicAddress(a), a).toBe(false);
  }
});

test("private addresses are allowed outside production, or when the operator says so", () => {
  expect(webhookPolicy({})).toEqual(open);
  expect(webhookPolicy({ NODE_ENV: "production" })).toEqual(strict);
  expect(webhookPolicy({ NODE_ENV: "production", NUMMO_WEBHOOK_ALLOW_PRIVATE: "1" })).toEqual(open);
});

describe("setting an endpoint", () => {
  test("a name is judged by every address it has; one that does not resolve yet is left to delivery", async () => {
    const at = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    const url = new URL("https://hooks.example.com/x");
    await checkWebhookUrl(url, strict, at("93.184.215.14"));
    await expect(checkWebhookUrl(url, strict, at("93.184.215.14", "10.0.0.1"))).rejects.toThrow(/not a public address/);
    await checkWebhookUrl(url, strict, () => Promise.reject(new Error("ENOTFOUND")));
    await expect(checkWebhookUrl(new URL("http://hooks.example.com/x"), strict, at("93.184.215.14"))).rejects.toThrow(/https/);
    await expect(checkWebhookUrl(new URL("ftp://hooks.example.com/x"), open)).rejects.toThrow(/https/);
    // Other spellings of 127.0.0.1 are normalised by the URL parser.
    for (const u of ["https://2130706433/", "https://0x7f.1/", "https://[::ffff:7f00:1]/"]) await expect(checkWebhookUrl(new URL(u), strict), u).rejects.toThrow(/not a public address/);
  });
});

describe("delivering", () => {
  test("connects to the address that was checked, asking for it once", async () => {
    let host: string | undefined;
    const port = await listen((q, r) => ((host = q.headers.host), r.end("ok")));
    let asked = 0;
    const resolve = async () => (asked++, [{ address: "127.0.0.1", family: 4 }]);
    // The name does not exist, so reaching the server proves the pinned address was used.
    expect(await postWebhook(`http://hooks.invalid:${port}/x`, { ...send, policy: open, resolve })).toBe(200);
    expect(host).toBe(`hooks.invalid:${port}`);
    expect(asked).toBe(1);
  });

  test("a name that moved to a private address is not called", async () => {
    let hits = 0;
    const port = await listen((_q, r) => (hits++, r.end("ok")));
    const resolve = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(postWebhook(`http://hooks.example.com:${port}/x`, { ...send, policy: strict, resolve })).rejects.toThrow(/not a public address/);
    await expect(postWebhook(`http://127.0.0.1:${port}/x`, { ...send, policy: strict })).rejects.toThrow(/not a public address/);
    expect(hits).toBe(0);
  });

  test("does not follow redirects", async () => {
    const paths: string[] = [];
    const port = await listen((q, r) => (paths.push(q.url!), r.writeHead(302, { location: "/inside" }).end()));
    expect(await postWebhook(`http://127.0.0.1:${port}/x`, { ...send, policy: open })).toBe(302);
    expect(paths).toEqual(["/x"]);
  });

  test("an endless response is not read, and a silent endpoint is given up on", async () => {
    const port = await listen((q, r) => {
      if (q.url === "/silent") return;
      r.writeHead(200);
      const t = setInterval(() => r.write("x".repeat(64 * 1024)), 1);
      r.on("close", () => clearInterval(t));
    });
    expect(await postWebhook(`http://127.0.0.1:${port}/endless`, { ...send, policy: open })).toBe(200);
    const started = Date.now();
    await expect(postWebhook(`http://127.0.0.1:${port}/silent`, { ...send, timeoutMs: 150, policy: open })).rejects.toThrow(/no answer within 150 ms/);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
