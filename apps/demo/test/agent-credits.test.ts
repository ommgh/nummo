import { describe, expect, test } from "vitest";
import { creditClient, type CreditState } from "../src/agent-credits.ts";

/** A shop selling 100 credits per USDC and charging 10 a call. */
function shop(opts: { cap?: string; balance?: number; buy?: () => Response } = {}) {
  let balance = opts.balance ?? 0;
  let saved: CreditState | null = null;
  const log: string[] = [];
  const make = () =>
    creditClient({
      api: "https://shop.test",
      pack: "1",
      cap: opts.cap ?? "2",
      refillBelow: 20,
      load: () => saved,
      save: (s) => (saved = s),
      payingFetch: async (url, init) => {
        const key = new Headers(init.headers).get("x-api-key");
        log.push(`buy ${new URL(url).search} ${key} spent=${saved?.spent}`);
        if (opts.buy) return opts.buy();
        balance += 100;
        return Response.json({ key: key ? null : "nummo_ck_test_1", balance: { remaining: String(balance) } });
      },
      fetch: async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer nummo_ck_test_1");
        if (balance < 10) return new Response(null, { status: 402, headers: { "x-balance-remaining": String(balance) } });
        balance -= 10;
        log.push("call");
        return new Response("ok", { headers: { "x-balance-remaining": String(balance) } });
      },
    });
  return { make, log, saved: () => saved, setSaved: (s: CreditState) => (saved = s) };
}

describe("creditClient", () => {
  test("buys once, spends the key, refills when low, and stops at the cap", async () => {
    const s = shop();
    const agent = s.make();
    // 9 calls leave 10 credits, below 20, so the tenth call buys first.
    for (let i = 0; i < 20; i++) expect((await agent.call("/chat")).status).toBe(200);
    expect(s.log.filter((l) => l.startsWith("buy"))).toEqual(["buy ?amount=1 null spent=1000000", "buy ?amount=1 nummo_ck_test_1 spent=2000000"]);
    await expect(agent.call("/chat")).rejects.toThrow(/cap of 2 USDC/);
    expect(s.saved()).toEqual({ key: "nummo_ck_test_1", balance: 0, spent: "2000000" });
    // A new process is held to the same cap.
    await expect(s.make().call("/chat")).rejects.toThrow(/cap/);
  });

  test("a refused payment does not count against the cap; an uncertain one does", async () => {
    const refused = shop({ buy: () => Response.json({ error: {} }, { status: 402 }) });
    await expect(refused.make().call("/chat")).rejects.toThrow(/could not buy credits \(402\)/);
    expect(refused.saved()!.spent).toBe("0");
    for (const status of [202, 503]) {
      const uncertain = shop({ buy: () => Response.json({}, { status }) });
      await expect(uncertain.make().call("/chat")).rejects.toThrow(String(status));
      expect(uncertain.saved()!.spent).toBe("1000000");
    }
  });
});
