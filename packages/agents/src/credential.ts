/**
 * Telling one x402 or MPP payment from another, and knowing its signature
 * before it is sent.
 *
 * A payment header holds a Solana transaction the buyer has signed and our
 * puller, its fee payer, has not. The transaction's message is what both sign,
 * so its hash names the payment however the header around it is written.
 */

import { createHash } from "node:crypto";
import { getBase58Decoder, getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { type KeychainSigner, Signer } from "@solana/pay-kit";

export type Credential = { protocol: "x402" | "mpp"; hash: string };

/** Header names in lower case, as every function here expects them. */
export function lower(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** The payment a request carries, or null. Looked for in the order pay-kit does: x402 first. */
export function credentialOf(headers: Record<string, string>): Credential | null {
  const h = lower(headers);
  const x402 = h["x-payment"] || h["payment-signature"];
  const mpp = /^payment\s+(.+)$/i.exec(h.authorization ?? "")?.[1];
  const text = x402 || mpp;
  if (!text) return null;
  const protocol = x402 ? "x402" : "mpp";
  try {
    const { payload } = JSON.parse(Buffer.from(text, x402 ? "base64" : "base64url").toString("utf8")) as { payload: { transaction: string } };
    const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(payload.transaction));
    return { protocol, hash: sha256(Uint8Array.from(messageBytes)) };
  } catch {
    // Not a transaction, so pay-kit will refuse it; the text itself is name enough.
    return { protocol, hash: sha256(text) };
  }
}

/**
 * The puller's signer, reporting each signature before it is used. pay-kit signs
 * after its own checks and sends right after, so `onSigned` runs at the last
 * moment nothing has left this process. If it throws, nothing does.
 */
export function reportingSigner(signer: KeychainSigner, onSigned: (messageHash: string, signature: string) => Promise<void>) {
  const report = async (messages: Uint8Array[], signatures: readonly Record<string, Uint8Array>[]) => {
    for (const [i, message] of messages.entries()) {
      // The fee payer's signature is the transaction's id.
      const own = signatures[i]?.[signer.address];
      if (own) await onSigned(sha256(message), getBase58Decoder().decode(own));
    }
  };
  return Signer.from({
    address: signer.address,
    signMessages: async (messages, config) => {
      const signed = await signer.signMessages(messages, config);
      await report(messages.map((m) => Uint8Array.from(m.content)), signed);
      return signed;
    },
    signTransactions: async (transactions, config) => {
      const signed = await signer.signTransactions(transactions, config);
      await report(transactions.map((t) => Uint8Array.from(t.messageBytes)), signed);
      return signed;
    },
  });
}
