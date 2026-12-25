/**
 * Runs SolanaChain against a local RPC that fails the way a validator does, and
 * prints how each failure was read. rpc.test.ts runs it once normally and once
 * with NODE_ENV=production, where kit reduces error messages to codes.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSigner } from "@solana/kit";
import { SolanaChain } from "../src/solana-chain.ts";

let preflight: unknown = null;
let logs: string[] = [];
let noAccount = "Invalid param: could not find account";
let status = 200;
const server = createServer((q, r) => {
  let body = "";
  q.on("data", (c) => (body += c)).on("end", () => {
    const { id, method } = JSON.parse(body) as { id: number; method: string };
    const reply = (x: object) => r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...x }));
    if (method === "getHealth" || method === "getBlockHeight") return; // never answers
    if (method === "getTokenAccountBalance") return reply({ error: { code: -32602, message: noAccount } });
    if (method === "getAccountInfo") {
      // The mint exists (its owner is the token program). Nothing else does.
      const first = !body.includes('"base64"') || body.includes("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
      return reply({ result: { context: { slot: 1 }, value: first ? { data: ["", "base64"], executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82 } : null } });
    }
    reply({ error: { code: -32002, message: "Transaction simulation failed", data: { err: preflight, logs, accounts: null, unitsConsumed: 0, returnData: null, innerInstructions: null } } });
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const puller = await generateKeyPairSigner();
const options = { network: "devnet" as const, puller, mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" };
const chain = new SolanaChain({ ...options, rpcUrl });
const send = async (c = chain) => {
  const r = await c.send({ signature: "x", wire: "AAAA", lastValidBlockHeight: 1n });
  return r.ok ? "ok" : `${r.error.kind}${r.definite ? "" : " (may still land)"}`;
};

const out: Record<string, unknown> = {};
for (const e of [
  "AccountNotFound",
  "InsufficientFundsForFee",
  { InsufficientFundsForRent: { account_index: 0 } },
  "BlockhashNotFound",
  "AlreadyProcessed",
  { InstructionError: [1, { Custom: 1 }] },
  { InstructionError: [1, { Custom: 17 }] },
  { InstructionError: [1, { Custom: 400 }] },
  { InstructionError: [1, { Custom: 508 }] },
  { InstructionError: [1, "InvalidAccountData"] },
]) {
  preflight = e;
  out[JSON.stringify(e)] = await send();
}
// The System program's error 1 while creating an account: the puller is short, not the customer.
preflight = { InstructionError: [1, { Custom: 1 }] };
logs = ["Program 11111111111111111111111111111111 invoke [2]", "Transfer: insufficient lamports 5000, need 2039280"];
out["puller short of rent"] = await send();
out["RPC down"] = await send(new SolanaChain({ ...options, rpcUrl: "http://127.0.0.1:1" }));
status = 503;
out["RPC answers 503"] = await send();
status = 200;
out["no USDC account"] = await chain.getTokenBalance(puller.address);
noAccount = "account missing"; // another provider's wording
out["no USDC account, other wording"] = await chain.getTokenBalance(puller.address);
const started = Date.now();
out["RPC never answers"] = await new SolanaChain({ ...options, rpcUrl, rpcTimeoutMs: 300 }).getBlockHeight().then(
  () => "answered",
  () => (Date.now() - started < 5_000 ? "gave up" : "too slow"),
);
console.log(JSON.stringify(out));
process.exit(0);
