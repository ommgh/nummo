/**
 * An agent that buys credits once and spends them, instead of paying for every
 * call (docs/guide/agent-credits.md; src/agent.ts pays per call). The first
 * purchase is one x402 or MPP payment and returns a spend key. Calls then carry
 * the key, with no transaction, and the agent buys again when the balance runs
 * low, never spending more than its cap.
 *
 *   node --env-file-if-exists=../../.env src/agent-credits.ts <keypair.json> [calls] [cap in USDC]
 *
 * The key and what has been spent are kept in agent-credits.state.json, so a second
 * run goes on with the same balance and the same cap. DEMO_URL (default
 * http://localhost:3000) and AGENT_RPC_URL (default devnet) can be set. Fund the
 * wallet with devnet USDC at https://faucet.circle.com; it needs no SOL.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { usdc } from "@usenummo/sdk";

/** `spent` is in USDC base units. `balance` is what the last answer said was left. */
export type CreditState = { key: string | null; balance: number; spent: string };

export type CreditClientOptions = {
  /** The API's address, such as "https://api.example.com". */
  api: string;
  /** A fetch that answers a 402 by paying it, such as PayKitClient's. Only used to buy. */
  payingFetch: (url: string, init: RequestInit) => Promise<Response>;
  /** USDC per purchase, and the most to spend in all. */
  pack: string;
  cap: string;
  /** Buy again when fewer credits than this are left. */
  refillBelow: number;
  load: () => CreditState | null;
  save: (s: CreditState) => void;
  fetch?: typeof fetch;
};

export function creditClient(o: CreditClientOptions) {
  const send = o.fetch ?? fetch;
  let state: CreditState = o.load() ?? { key: null, balance: 0, spent: "0" };
  const update = (change: Partial<CreditState>) => o.save((state = { ...state, ...change }));
  const canBuy = () => BigInt(state.spent) + usdc(o.pack) <= usdc(o.cap);

  async function buy() {
    if (!canBuy()) throw new Error(`the cap of ${o.cap} USDC does not allow another ${o.pack} USDC purchase`);
    // Counted before paying: if this process dies half way, the next one must not spend it again.
    const before = state.spent;
    update({ spent: String(BigInt(before) + usdc(o.pack)) });
    // The key goes in X-Api-Key here, because an MPP payment needs Authorization. It says whose balance to add to.
    const res = await o.payingFetch(`${o.api}/credits?amount=${o.pack}`, { method: "POST", headers: state.key ? { "x-api-key": state.key } : {} });
    const body = (await res.json().catch(() => ({}))) as { key?: string | null; balance?: { remaining: string } | null; message?: string };
    if (res.status >= 400 && res.status < 500) update({ spent: before }); // refused, so not charged
    if (res.status !== 200 || !body.balance) throw new Error(`could not buy credits (${res.status}): ${JSON.stringify(body)}`);
    update({ key: body.key ?? state.key, balance: Number(body.balance.remaining) });
    if (!state.key) throw new Error("this wallet has credits here already; sign in with it to get a key (docs/guide/agent-credits.md)");
  }

  return {
    get state() {
      return state;
    },
    /** Call a route behind the paywall, buying credits first when there are too few. */
    async call(path: string, init: RequestInit = {}): Promise<Response> {
      if (!state.key || (state.balance < o.refillBelow && canBuy())) await buy();
      const once = async () => {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${state.key}`);
        const res = await send(`${o.api}${path}`, { ...init, headers });
        const left = res.headers.get("x-balance-remaining");
        if (left !== null) update({ balance: Number(left) });
        return res;
      };
      const res = await once();
      if (res.status !== 402) return res;
      await buy();
      return once();
    },
  };
}

if (import.meta.main) {
  const [keyFile, calls = "5", cap = "3"] = process.argv.slice(2);
  if (!keyFile) {
    console.error("usage: agent-credits.ts <keypair.json> [calls] [cap in USDC]");
    process.exit(1);
  }
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  const { ClientPermissions, PayKitClient, usd } = await import("@solana/pay-kit/client");
  const api = (process.env.DEMO_URL ?? "http://localhost:3000").replace(/\/$/, "");
  const pack = "1";
  const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(keyFile, "utf8")) as number[]));
  // The wallet's own limits, whatever the server asks for: this site, devnet, one pack per payment.
  const permissions = ClientPermissions.builder().allowOrigin(new URL(api).origin).onlyNetwork("devnet").maxAmountPerPayment(usd(pack)).build();
  const wallet = await PayKitClient.builder()
    .signer(signer)
    .rpcUrl(process.env.AGENT_RPC_URL ?? "https://api.devnet.solana.com")
    .network("devnet")
    .permissions(permissions)
    .build();

  const file = "agent-credits.state.json";
  const agent = creditClient({
    api,
    payingFetch: (url, init) => wallet.fetch(url, init),
    pack,
    cap,
    refillBelow: 20,
    load: () => {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as CreditState;
      } catch {
        return null;
      }
    },
    // The key spends money, so only this user may read it.
    save: (s) => writeFileSync(file, JSON.stringify(s), { mode: 0o600 }),
  });

  console.log(`agent ${signer.address}, buying ${pack} USDC of credits at a time, at most ${cap} USDC in all`);
  for (let i = 1; i <= Number(calls); i++) {
    const started = Date.now();
    const res = await agent.call("/agent/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: `question ${i}` }),
    });
    console.log(`${i}. ${res.status} in ${Date.now() - started} ms, ${agent.state.balance} credits left: ${await res.text()}`);
    if (!res.ok) process.exit(1);
  }
}
