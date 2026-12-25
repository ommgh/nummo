/**
 * The real pay-kit, server and client, against a stub RPC node on this machine:
 * proves that a purchase is written down before its transaction is sent, that the
 * fee limits hold, and that an unconfirmed payment is not sent twice. Keys are
 * made up for the run; nothing here touches a cluster.
 */

import { createServer, type Server } from "node:http";
import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createKeyPairSignerFromBytes, getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { ClientPermissions, createPayKitClient, usd } from "@solana/pay-kit/client";
import { applyConfig, type Db, getCustomer, listUnresolvedIntents, type Scope } from "@usenummo/db";
import { closeTestDb, exampleConfig, freshScope, testDb } from "../../db/test/helpers.ts";
import { toDocument, usdc } from "../../config/src/index.ts";
import { type AgentPayments, agentPaymentsFromEnv, credentialOf } from "../src/index.ts";

const MERCHANT = "HspFJvU6QLVsKYsejHc3ccVSS8iXcKK51FobSmLBbKc4";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** 64 bytes, as in a Solana keypair file. */
function keypair(): number[] {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const tail = (k: Buffer) => [...k.subarray(-32)];
  return [...tail(privateKey.export({ format: "der", type: "pkcs8" })), ...tail(publicKey.export({ format: "der", type: "spki" }))];
}

/** A six-decimal SPL mint. */
const mint = Buffer.alloc(82);
mint[44] = 6;
mint[45] = 1;

let db: Db;
let scope: Scope;
let rpc: Server;
let shop: Server;
let agents: AgentPayments;
let origin: string;
let rpcUrl: string;
/** Whether the stub cluster confirms what it is sent. */
let confirming = true;
let onSend: () => Promise<void> = async () => {};
const sent = new Map<string, string>();
const headersSeen: Record<string, string>[] = [];

/** A new one each time, as on a cluster: two transfers with the same blockhash and amount are one transaction. */
const blockhash = () => getBase58Decoder().decode(randomBytes(32));

async function answer(method: string, params: unknown[]): Promise<unknown> {
  const context = { slot: 100 };
  switch (method) {
    case "getLatestBlockhash":
      return { context, value: { blockhash: blockhash(), lastValidBlockHeight: 1_000 } };
    case "getAccountInfo":
      return { context, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1, owner: TOKEN_PROGRAM, rentEpoch: 0, space: 82 } };
    case "simulateTransaction":
      return { context, value: { err: null, logs: [], unitsConsumed: 5_000, accounts: null, returnData: null, innerInstructions: [] } };
    case "sendTransaction": {
      await onSend();
      const wire = params[0] as string;
      const signature = getBase58Decoder().decode(Object.values(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).signatures)[0]!);
      sent.set(signature, wire);
      return signature;
    }
    case "getSignatureStatuses": {
      const at = (s: string) => (confirming && sent.has(s) ? { slot: 100, confirmations: 1, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null);
      return { context, value: (params[0] as string[]).map(at) };
    }
    case "getTransaction": {
      const wire = confirming ? sent.get(params[0] as string) : undefined;
      return wire ? parsed(wire) : null;
    }
    default:
      throw new Error(`the stub RPC does not answer ${method}`);
  }
}

/** A sent transaction as `jsonParsed`, as far as anyone here reads it: the token transfer. */
function parsed(wire: string) {
  const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
  const m = getCompiledTransactionMessageDecoder().decode(messageBytes) as unknown as {
    staticAccounts: string[];
    instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
  };
  const instructions = m.instructions.map((ix) => {
    const programId = m.staticAccounts[ix.programAddressIndex]!;
    if (programId !== TOKEN_PROGRAM) return { programId };
    const [source, mintAddress, destination, authority] = ix.accountIndices!.map((i) => m.staticAccounts[i]!);
    const tokenAmount = { amount: String(Buffer.from(ix.data!).readBigUInt64LE(1)), decimals: 6 };
    return { programId, program: "spl-token", parsed: { type: "transferChecked", info: { source, mint: mintAddress, destination, authority, tokenAmount } } };
  });
  return { slot: 100, version: 0, meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions } } };
}

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  db = await testDb();
  rpc = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", async () => {
      if (!raw) return res.end("{}");
      const { id, method, params } = JSON.parse(raw) as { id: unknown; method: string; params: unknown[] };
      res.setHeader("content-type", "application/json");
      try {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: await answer(method, params) }));
      } catch (e) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: (e as Error).message } }));
      }
    });
  });
  rpcUrl = await listen(rpc);
  agents = await agentPaymentsFromEnv(db, { NUMMO_TEST_PULLER_KEY: JSON.stringify(keypair()), NUMMO_TEST_RPC_URL: rpcUrl });
  shop = createServer(async (req, res) => {
    const headers = req.headers as Record<string, string>;
    headersSeen.push(headers);
    const r = await agents.topUp(scope, { request: { method: "POST", url: `${origin}${req.url}`, headers }, featureId: "credits" });
    if (r.status === "payment_required") res.writeHead(r.response.status, r.response.headers).end(r.response.body);
    else res.writeHead(r.status === "pending" ? 202 : 200, { "content-type": "application/json" }).end(JSON.stringify(r));
  });
  origin = await listen(shop);
});

afterAll(async () => {
  await new Promise((r) => shop.close(r));
  await new Promise((r) => rpc.close(r));
  await closeTestDb();
});

beforeEach(async () => {
  confirming = true;
  onSend = async () => {};
  sent.clear();
  headersSeen.length = 0;
  scope = await freshScope(db);
  await applyConfig(db, scope, toDocument({ ...exampleConfig, payTo: MERCHANT, topUps: [{ feature: "credits", price: usdc("0.01") }] }));
});

async function buyer(secret = keypair()) {
  const signer = await createKeyPairSignerFromBytes(Uint8Array.from(secret));
  const permissions = ClientPermissions.builder().allowOrigin(origin).onlyNetwork("devnet").maxAmountPerPayment(usd("1")).build();
  return { address: signer.address, client: await createPayKitClient({ signer, rpcUrl, network: "devnet", permissions }) };
}

test("x402: the signature is on record before the transaction is sent, and one payment buys one pack", async () => {
  const { address, client } = await buyer();
  let onRecord: unknown;
  onSend = async () => void (onRecord = (await listUnresolvedIntents(db, scope))[0]);
  const res = await client.fetch(`${origin}/credits`, { method: "POST" }, "x402");
  const body = await res.json();
  expect([res.status, body]).toMatchObject([200, { status: "completed", customerId: `wallet:${address}`, balance: { remaining: "100" }, key: expect.stringMatching(/^nummo_ck_test_/) }]);
  const [signature] = [...sent.keys()];
  expect(sent.size).toBe(1);
  expect(onRecord).toMatchObject({ kind: "topup", status: "pending", signature, inProgress: true });
  expect(body.purchase.transaction).toBe(signature);
  expect(await listUnresolvedIntents(db, scope)).toEqual([]);

  // The same payment again, in a header written differently: one purchase, and nothing sent.
  const header = headersSeen.at(-1)!["payment-signature"] ?? headersSeen.at(-1)!["x-payment"]!;
  const rewritten = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(header, "base64").toString()), extra: 1 })).toString("base64");
  expect(credentialOf({ "payment-signature": rewritten })!.hash).toBe(credentialOf({ "payment-signature": header })!.hash);
  const again = await fetch(`${origin}/credits`, { method: "POST", headers: { "payment-signature": rewritten } });
  expect(await again.json()).toMatchObject({ status: "completed", replayed: true, key: null, purchase: { id: body.purchase.id } });
  expect(sent.size).toBe(1);
  expect((await getCustomer(db, scope, `wallet:${address}`)).invoices).toHaveLength(1);
});

test("MPP: the same, with the payer read from the transaction", async () => {
  const { address, client } = await buyer();
  let onRecord: unknown;
  onSend = async () => void (onRecord = (await listUnresolvedIntents(db, scope))[0]);
  const res = await client.fetch(`${origin}/credits`, { method: "POST" }, "mpp");
  const body = await res.json();
  expect([res.status, body]).toMatchObject([200, { status: "completed", customerId: `wallet:${address}`, balance: { remaining: "100" }, key: expect.any(String) }]);
  expect(onRecord).toMatchObject({ protocol: "mpp", status: "pending", signature: [...sent.keys()][0] });
  const again = await fetch(`${origin}/credits`, { method: "POST", headers: { authorization: headersSeen.at(-1)!.authorization! } });
  expect(await again.json()).toMatchObject({ replayed: true, key: null });
  expect(sent.size).toBe(1);
});

test("a payment that makes the puller pay a high network fee is refused unsigned", async () => {
  const secret = keypair();
  const { client } = await buyer(secret);
  await client.fetch(`${origin}/credits`, { method: "POST" }, "x402");
  const seen = headersSeen.at(-1)!;
  const payment = JSON.parse(Buffer.from(seen["payment-signature"] ?? seen["x-payment"]!, "base64").toString()) as { payload: { transaction: string } };
  sent.clear();
  // The same purchase at a price pay-kit would allow and we do not (its x402 default is 5,000,000), signed again.
  const wire = Buffer.from(payment.payload.transaction, "base64");
  const price = wire.indexOf(Buffer.from([9, 3, 1, 0, 0, 0, 0, 0, 0, 0]));
  expect(price).toBeGreaterThan(0);
  wire.writeBigUInt64LE(1_000_000n, price + 2);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(secret.slice(0, 32))]), format: "der", type: "pkcs8" });
  sign(null, wire.subarray(1 + 64 * wire[0]!), key).copy(wire, 1 + 64);
  payment.payload.transaction = wire.toString("base64");
  const res = await fetch(`${origin}/credits`, { method: "POST", headers: { "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") } });
  expect(res.status).toBe(402);
  expect(JSON.stringify(await res.json())).toMatch(/compute.*price|price.*too_high/i);
  expect(sent.size).toBe(0);
  expect(await listUnresolvedIntents(db, scope)).toEqual([]);
});

// pay-kit waits 30 seconds for a confirmation, so this one is slow.
test("a payment that cannot be confirmed stays on record, and is recorded once it lands", async () => {
  const { address, client } = await buyer();
  confirming = false;
  const res = await client.fetch(`${origin}/credits`, { method: "POST" }, "x402");
  expect([res.status, await res.json()]).toMatchObject([202, { status: "pending" }]);
  expect(await listUnresolvedIntents(db, scope)).toMatchObject([{ status: "pending", signature: [...sent.keys()][0], inProgress: false }]);
  expect(await agents.reconcile(scope)).toEqual({ recorded: 0, failed: 0, unresolved: 1 });
  confirming = true;
  expect(await agents.reconcile(scope)).toEqual({ recorded: 1, failed: 0, unresolved: 0 });
  expect((await getCustomer(db, scope, `wallet:${address}`)).balances).toMatchObject([{ featureId: "credits", balance: "100" }]);
  expect(sent.size).toBe(1);
}, 120_000);
