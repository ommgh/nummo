/**
 * `sign-in-with-x` for Solana wallets: x402's way for a wallet to say who it is
 * without paying (specs/extensions/sign-in-with-x.md in x402-foundation/x402).
 * The wallet signs a short text naming this site; we check the text names the
 * origin the merchant configured, is minutes old, and has not been used before.
 */

import { createPublicKey, randomBytes, verify } from "node:crypto";
import { getBase58Encoder } from "@solana/kit";
import { type Db, type Env, kv, NummoError, type Scope } from "@usenummo/db";

const MAX_AGE_MS = 5 * 60_000;
/** How far a wallet's clock may run ahead of ours. */
const MAX_AHEAD_MS = 30_000;

const GENESIS: Record<Env, string> = { live: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", test: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1" };

export type SignInFields = {
  domain: string;
  address: string;
  statement?: string;
  uri: string;
  version: string;
  chainId: string;
  nonce: string;
  issuedAt: string;
  expirationTime?: string;
  notBefore?: string;
  requestId?: string;
  resources?: string[];
};

/** The exact text the wallet signs. */
export function signInMessage(f: SignInFields): string {
  const lines = [`${f.domain} wants you to sign in with your Solana account:`, f.address, ""];
  if (f.statement) lines.push(f.statement, "");
  lines.push(`URI: ${f.uri}`, `Version: ${f.version}`, `Chain ID: ${f.chainId.replace(/^solana:/, "")}`, `Nonce: ${f.nonce}`, `Issued At: ${f.issuedAt}`);
  if (f.expirationTime) lines.push(`Expiration Time: ${f.expirationTime}`);
  if (f.notBefore) lines.push(`Not Before: ${f.notBefore}`);
  if (f.requestId) lines.push(`Request ID: ${f.requestId}`);
  if (f.resources?.length) lines.push("Resources:", ...f.resources.map((r) => `- ${r}`));
  return lines.join("\n");
}

/** The `extensions` entry of a 402 that offers wallet sign-in. */
export function signInExtension(env: Env, publicUrl: string, resource: string, now = new Date()) {
  const base = new URL(publicUrl);
  const at = new URL(resource);
  const text = { type: "string" };
  return {
    "sign-in-with-x": {
      info: {
        domain: base.host,
        uri: new URL(at.pathname + at.search, base).toString(),
        version: "1",
        nonce: randomBytes(16).toString("hex"),
        issuedAt: now.toISOString(),
        expirationTime: new Date(now.getTime() + MAX_AGE_MS).toISOString(),
      },
      supportedChains: [{ chainId: `solana:${GENESIS[env]}`, type: "ed25519", signatureScheme: "siws" }],
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          ...Object.fromEntries(
            ["domain", "address", "statement", "version", "chainId", "type", "nonce", "requestId", "signatureScheme", "signature"].map((k) => [k, text]),
          ),
          uri: { type: "string", format: "uri" },
          ...Object.fromEntries(["issuedAt", "expirationTime", "notBefore"].map((k) => [k, { type: "string", format: "date-time" }])),
          resources: { type: "array", items: { type: "string", format: "uri" } },
        },
        required: ["domain", "address", "uri", "version", "chainId", "type", "nonce", "issuedAt", "signature"],
      },
    },
  };
}

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** Points of small order, by y coordinate. A signature under one of these can be made without any key. */
const SMALL_ORDER = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

/** The bytes a base58 string stands for, or null unless there are exactly `size` of them. */
function base58(s: string, size: number): Uint8Array | null {
  try {
    const bytes = Uint8Array.from(getBase58Encoder().encode(s));
    return bytes.length === size ? bytes : null;
  } catch {
    return null;
  }
}

function verifySignature(message: string, signature: Uint8Array, publicKey: Uint8Array): boolean {
  const y = Buffer.from(publicKey);
  y[31]! &= 0x7f;
  if (SMALL_ORDER.has(y.toString("hex"))) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, publicKey]), format: "der", type: "spki" });
    return verify(null, Buffer.from(message, "utf8"), key, signature);
  } catch {
    return false;
  }
}

const refuse = (why: string) => new NummoError("invalid_sign_in", `SIGN-IN-WITH-X: ${why}`);

const REQUIRED = ["domain", "address", "uri", "version", "chainId", "nonce", "issuedAt", "signature"] as const;
const OPTIONAL = ["statement", "expirationTime", "notBefore", "requestId", "type", "signatureScheme"] as const;

function parse(header: string): SignInFields & { signature: string } {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw refuse("not base64 JSON");
  }
  if (!raw || typeof raw !== "object") throw refuse("not a JSON object");
  // A line break in a field could make the signed text say something else.
  const line = (v: unknown) => typeof v === "string" && v !== "" && !/[\r\n]/.test(v);
  for (const k of REQUIRED) if (!line(raw[k])) throw refuse(`${k} is missing or malformed`);
  for (const k of OPTIONAL) if (raw[k] !== undefined && !line(raw[k])) throw refuse(`${k} is malformed`);
  if (raw.resources !== undefined && !(Array.isArray(raw.resources) && raw.resources.every(line))) throw refuse("resources is malformed");
  return raw as unknown as SignInFields & { signature: string };
}

/**
 * The wallet a SIGN-IN-WITH-X header proves. `publicUrl` is the merchant's
 * configured origin: the request's own Host could be anything, so a signature
 * made for another site must not be compared with it. Throws `invalid_sign_in`.
 */
export async function verifySignIn(db: Db, scope: Scope, header: string, publicUrl: string | undefined, now = new Date()): Promise<string> {
  if (!publicUrl) throw refuse("not accepted here (set publicUrl on the paywall)");
  if (header.length > 8_192) throw refuse("too long");
  const f = parse(header);
  const site = new URL(publicUrl);
  let uri: URL;
  try {
    uri = new URL(f.uri);
  } catch {
    throw refuse("uri is not a URL");
  }
  if (f.domain !== site.host || uri.origin !== site.origin) throw refuse(`signed for ${f.domain}, not ${site.host}`);
  if (f.version !== "1") throw refuse("version must be 1");
  if (f.chainId !== `solana:${GENESIS[scope.env]}`) throw refuse(`chainId must be solana:${GENESIS[scope.env]}`);

  const issued = Date.parse(f.issuedAt);
  if (!(issued >= now.getTime() - MAX_AGE_MS)) throw refuse("issuedAt is more than 5 minutes ago; sign again");
  if (issued > now.getTime() + MAX_AHEAD_MS) throw refuse("issuedAt is in the future");
  if (f.expirationTime !== undefined && !(Date.parse(f.expirationTime) > now.getTime())) throw refuse("expired; sign again");
  if (f.notBefore !== undefined && !(Date.parse(f.notBefore) <= now.getTime())) throw refuse("not valid yet");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(f.nonce)) throw refuse("nonce must be 8 to 128 letters, digits, - or _");

  const publicKey = base58(f.address, 32);
  const signature = base58(f.signature, 64);
  if (!publicKey || !signature || !verifySignature(signInMessage(f), signature, publicKey)) throw refuse("the signature does not match");

  // Last, so only the wallet itself can use up a nonce. Kept until the message is too old to pass anyway.
  const expires = new Date(issued + MAX_AGE_MS + 60_000);
  const first = await kv.update(
    db,
    `siwx:${scope.orgId}:${scope.env}:${f.address}:${f.nonce}`,
    (used) => (used === null ? { op: "set", value: "used", result: true } : { op: "noop", result: false }),
    () => expires,
  );
  if (!first) throw refuse("this nonce has been used; sign again");
  return f.address;
}
