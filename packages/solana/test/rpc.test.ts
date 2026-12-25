import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, generateKeyPairSigner } from "@solana/kit";
import { SUBSCRIPTIONS_PROGRAM_ADDRESS } from "@solana/subscriptions";
import { describe, expect, test } from "vitest";
import { SolanaChain } from "../src/solana-chain.ts";

/**
 * How failures are read decides who pays for them: "insufficient_funds" starts
 * the failed-payment process, "transient" is ours.
 */
const expected = {
  '"AccountNotFound"': "transient",
  '"InsufficientFundsForFee"': "transient",
  '{"InsufficientFundsForRent":{"account_index":0}}': "transient",
  '"BlockhashNotFound"': "transient",
  '"AlreadyProcessed"': "transient (may still land)",
  '{"InstructionError":[1,{"Custom":1}]}': "insufficient_funds",
  '{"InstructionError":[1,{"Custom":17}]}': "account_frozen",
  '{"InstructionError":[1,{"Custom":400}]}': "ceiling_reached",
  '{"InstructionError":[1,{"Custom":508}]}': "subscription_cancelled",
  '{"InstructionError":[1,"InvalidAccountData"]}': "unknown",
  "puller short of rent": "transient",
  "RPC down": "transient (may still land)",
  "RPC answers 503": "transient (may still land)",
  "no USDC account": null,
  "no USDC account, other wording": null,
  "RPC never answers": "gave up",
};

describe("SolanaChain reads RPC failures by code", () => {
  // kit strips error messages to codes in production, which only a separate process can show.
  for (const NODE_ENV of ["development", "production"]) {
    test(`with NODE_ENV=${NODE_ENV}`, async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./rpc-child.ts", import.meta.url))], { env: { ...process.env, NODE_ENV } });
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual(expected);
    }, 60_000);
  }
});

describe("a returning customer's transaction", () => {
  test("closes the old record before subscribing, for one customer signature and with the puller paying", async () => {
    const mint = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    const server = createServer((q, r) => {
      let body = "";
      q.on("data", (c) => (body += c)).on("end", () => {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        const value =
          method === "getLatestBlockhash"
            ? { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 200 }
            : body.includes(mint)
              ? { data: ["", "base64"], executable: false, lamports: 1, owner: TOKEN, rentEpoch: 0, space: 82 }
              : null; // no Subscription Authority: it is created in the same transaction
        r.setHeader("content-type", "application/json");
        r.end(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value } }));
      });
    }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const [puller, wallet, merchant] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
      const chain = new SolanaChain({ network: "devnet", rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, puller, mint });
      const plan = {
        address: await chain.findPlanAddress(merchant.address, 1n),
        owner: merchant.address,
        planId: 1n,
        mint,
        amount: 2_000_000n,
        periodHours: 1,
        createdAt: 1n,
        endTs: 0n,
        status: "active" as const,
        pullers: [puller.address],
        destinations: [merchant.address],
      };
      const programs = async (closeExisting?: { reason: "expired" | "abandoned"; payer: string }) => {
        const built = await chain.buildActivation({ plan, subscriber: wallet.address, firstPull: 2_000_000n, closeExisting });
        const tx = getTransactionDecoder().decode(getBase64Encoder().encode(built.transaction));
        const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
          staticAccounts: string[];
          instructions: { programAddressIndex: number; accountIndices?: number[]; data?: Uint8Array }[];
        };
        return {
          signers: Object.keys(tx.signatures),
          feePayer: msg.staticAccounts[0],
          ours: msg.instructions.filter((i) => msg.staticAccounts[i.programAddressIndex] === SUBSCRIPTIONS_PROGRAM_ADDRESS).map((i) => ({ op: i.data![0]!, accounts: (i.accountIndices ?? []).map((a) => msg.staticAccounts[a]!) })),
        };
      };
      const record = await chain.findSubscriptionAddress(plan.address, wallet.address);
      const plain = await programs();
      for (const reason of ["expired", "abandoned"] as const) {
        const back = await programs({ reason, payer: puller.address });
        expect(back.feePayer).toBe(puller.address);
        expect([...back.signers].sort()).toEqual([puller.address, wallet.address].sort());
        // The same activation as for a new customer, after one instruction that closes the old record.
        expect(back.ours.slice(1).map((i) => i.op)).toEqual(plain.ours.map((i) => i.op));
        expect(back.ours[0]!.accounts).toContain(record);
        expect(back.ours[0]!.accounts).toContain(reason === "expired" ? wallet.address : puller.address);
      }
    } finally {
      server.close();
    }
  });
});
