/** GET /v1/customers/:id/autopay: what a customer signed, what is left of it, and whether their wallet holds enough. */

import { formatBaseUnits } from "@usenummo/core";
import { type Db, getAutopay, type Scope } from "@usenummo/db";
import type { Chains } from "./chains.ts";

export async function getAutopayStatus(db: Db, chains: Chains, scope: Scope, customerId: string) {
  const a = await getAutopay(db, scope, customerId);
  if (!a) return { customerId, autopay: null };
  const { wallet, cap, used, queued, remaining, ...rest } = a;
  const chain = chains[scope.env];
  // undefined: we could not ask. null: the wallet has no USDC account, which holds nothing.
  const read = chain ? await chain.getTokenBalance(wallet).catch(() => undefined) : undefined;
  const balance = read === null ? 0n : read;
  return {
    customerId,
    autopay: {
      ...rest,
      cap: formatBaseUnits(cap),
      used: formatBaseUnits(used),
      queued: formatBaseUnits(queued),
      remaining: formatBaseUnits(remaining),
      wallet: {
        address: wallet,
        balance: balance === undefined ? null : formatBaseUnits(balance),
        /** Whether the wallet holds enough for the charges waiting now, and for everything that may still be charged this period. Null when the balance could not be read. */
        coversQueued: balance === undefined ? null : balance >= queued,
        coversRemaining: balance === undefined ? null : balance >= queued + remaining,
      },
    },
  };
}
