import { expect, test } from "vitest";
import { backoffMs, parseDuration, settingsFromEnv } from "../src/index.ts";

test("durations and defaults", () => {
  expect(parseDuration("90s")).toBe(90_000);
  expect(parseDuration("6h")).toBe(21_600_000);
  const s = settingsFromEnv({});
  expect(s.threshold).toBe(5_000_000n);
  expect(s.retrySchedule).toEqual([1, 6, 24, 72].map((h) => h * 3_600_000));
  expect(s.closeWindowMs(720 * 3_600_000)).toBe(3_600_000);
  expect(s.closeWindowMs(3_600_000)).toBe(360_000);
  expect(() => settingsFromEnv({ NUMMO_RETRY_SCHEDULE: "6h,1h" })).toThrow();
  expect(backoffMs(1)).toBe(10_000);
  expect(backoffMs(30)).toBe(6 * 3_600_000);
});

test("mainnet chain: USDC only unless allowed, priority fee by default, warnings", async () => {
  const { chainsFromEnv } = await import("../src/index.ts");
  // A real keypair: loadKeypair checks the public key matches the seed.
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = JSON.stringify([
    ...Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url"),
    ...Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"),
  ]);
  const warnings: string[] = [];
  const chains = await chainsFromEnv({ NUMMO_LIVE_PULLER_KEY: key }, (m) => warnings.push(m));
  expect(chains.live?.network).toBe("mainnet");
  expect(chains.live?.mint).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  expect(warnings.join(" ")).toContain("public mainnet RPC");
  expect(warnings.join(" ")).not.toContain("priority fee");
  await expect(chainsFromEnv({ NUMMO_LIVE_PULLER_KEY: key, NUMMO_LIVE_MINT: "So11111111111111111111111111111111111111112" }, () => {})).rejects.toThrow(/not mainnet USDC/);
  const zero: string[] = [];
  await chainsFromEnv({ NUMMO_LIVE_PULLER_KEY: key, NUMMO_LIVE_PRIORITY_FEE: "0", NUMMO_LIVE_RPC_URL: "https://rpc.example" }, (m) => zero.push(m));
  expect(zero).toEqual([expect.stringContaining("no priority fee")]);
});

test("production needs a public URL: it is written into on-chain plan metadata", () => {
  expect(() => settingsFromEnv({ NODE_ENV: "production" })).toThrow(/NUMMO_PUBLIC_URL/);
  expect(settingsFromEnv({ NODE_ENV: "production", NUMMO_PUBLIC_URL: "https://bill.example.com/" }).publicUrl).toBe("https://bill.example.com");
  expect(settingsFromEnv({}).publicUrl).toBe("http://localhost:8787");
});

test("a relative puller key path is taken from the repository root, whatever the working directory", async () => {
  const { keyBytes } = await import("../src/index.ts");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { basename } = await import("node:path");
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  // node_modules is ignored by git and always there.
  const dir = mkdtempSync(`${root}node_modules/.key-test-`);
  const cwd = process.cwd();
  try {
    writeFileSync(`${dir}/k.json`, "[1,2,3]");
    process.chdir(fileURLToPath(new URL("../", import.meta.url)));
    expect(keyBytes(`./node_modules/${basename(dir)}/k.json`)).toEqual(Uint8Array.of(1, 2, 3));
    expect(keyBytes(`${dir}/k.json`)).toEqual(Uint8Array.of(1, 2, 3));
    expect(keyBytes(" [4,5]")).toEqual(Uint8Array.of(4, 5));
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  }
});
