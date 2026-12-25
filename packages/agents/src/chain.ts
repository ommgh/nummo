/** The two questions agent payments ask a Solana RPC node: did this transaction land, and who paid. */

async function rpc<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.result === undefined) throw new Error(`${method}: ${json.error?.message ?? `HTTP ${res.status}`}`);
  return json.result;
}

/** A transaction not seen by now never will be: its blockhash expires in under two minutes. */
export const GIVE_UP_MS = 10 * 60_000;

/** What became of a transaction sent around `since`. `unknown` means ask again later. */
export async function transactionState(rpcUrl: string, signature: string, since: Date): Promise<"landed" | "failed" | "unknown"> {
  type Status = { err: unknown; confirmationStatus?: string } | null;
  const { value } = await rpc<{ value: Status[] }>(rpcUrl, "getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
  const s = value[0];
  if (!s) return Date.now() - since.getTime() > GIVE_UP_MS ? "failed" : "unknown";
  if (s.err) return "failed";
  return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "landed" : "unknown";
}

type ParsedIx = { program?: string; parsed?: { type?: string; info?: { authority?: string; multisigAuthority?: string } } };
type ParsedTx = { transaction: { message: { instructions: ParsedIx[] } }; meta?: { innerInstructions?: { instructions: ParsedIx[] }[] } } | null;

/**
 * The wallet that authorised the token transfer in a settled payment. pay-kit
 * reports the payer for x402 but not for MPP, so read it from the transaction.
 * Retried briefly: the transaction is confirmed, but an RPC node may lag.
 */
export async function transferAuthority(rpcUrl: string, signature: string, attempts = 5): Promise<string | undefined> {
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1_000));
    const tx = await rpc<ParsedTx>(rpcUrl, "getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    if (!tx) continue;
    const all = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((x) => x.instructions)];
    // The first transfer is the base amount to the merchant; fee splits come after it.
    const transfer = all.find((ix) => ix.program?.startsWith("spl-token") && (ix.parsed?.type === "transferChecked" || ix.parsed?.type === "transfer"));
    return transfer?.parsed?.info?.authority ?? transfer?.parsed?.info?.multisigAuthority;
  }
  return undefined;
}
