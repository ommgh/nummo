import { describe, expect, test } from "vitest";
import { classify } from "../src/errors.ts";
import { FakeChain } from "../src/fake-chain.ts";

const U = 1_000_000n;

/** The S1 table from spikes/README.md, replayed against the fake. */
describe("FakeChain follows the program as observed on devnet (spike S1)", () => {
  test("partial pulls up to the plan amount, then rejection with 400; rollover resets", async () => {
    const chain = new FakeChain();
    const plan = chain.createPlan({ owner: "merchant", amount: 70n * U, periodHours: 1 });
    const wallet = chain.wallet(200n * U);
    const built = await chain.buildActivation({ plan, subscriber: wallet, firstPull: 20n * U });
    const tx = await chain.cosign(chain.walletSign(built.transaction, wallet), built.message, wallet, built.lastValidBlockHeight);
    expect(await chain.send(tx)).toEqual({ ok: true });
    const subAddr = await chain.findSubscriptionAddress(plan.address, wallet);

    const pull = async (amount: bigint) => {
      const r = await chain.send(await chain.preparePull({ plan, subscriptionAddress: subAddr, subscriber: wallet, amount }));
      return r.ok ? "ok" : r.error.code;
    };
    expect(await pull(5n * U)).toBe("ok");
    expect(await pull(5n * U)).toBe("ok");
    expect(await pull(50n * U)).toBe(400);
    expect(await pull(40n * U)).toBe("ok");
    expect(await pull(1n)).toBe(400);
    const s = (await chain.getSubscription(subAddr))!;
    expect(s.amountPulledInPeriod).toBe(70n * U);
    expect(chain.balances.get("merchant")).toBe(70n * U);
    expect(chain.balances.get(wallet)).toBe(130n * U);

    chain.advance(2.5 * 3_600_000);
    expect(await pull(20n * U)).toBe("ok");
    const after = (await chain.getSubscription(subAddr))!;
    expect(after.amountPulledInPeriod).toBe(20n * U);
    expect(after.currentPeriodStart.getTime() - s.currentPeriodStart.getTime()).toBe(2 * 3_600_000); // whole periods, anchored
  });

  test("cancel ends pulls at the period end with 508; a short balance fails with token error 1", async () => {
    const chain = new FakeChain();
    const plan = chain.createPlan({ owner: "m", amount: 10n * U, periodHours: 1 });
    const wallet = chain.wallet(3n * U);
    const b = await chain.buildActivation({ plan, subscriber: wallet, firstPull: 2n * U });
    await chain.send(await chain.cosign(chain.walletSign(b.transaction, wallet), b.message, wallet, b.lastValidBlockHeight));
    const subAddr = await chain.findSubscriptionAddress(plan.address, wallet);
    const pull = async (amount: bigint) => {
      const r = await chain.send(await chain.preparePull({ plan, subscriptionAddress: subAddr, subscriber: wallet, amount }));
      return r.ok ? "ok" : r.error.kind;
    };
    expect(await pull(2n * U)).toBe("insufficient_funds");
    chain.cancel(subAddr);
    expect(await pull(1n * U)).toBe("ok"); // still inside the period
    chain.advance(3_600_000);
    expect(await pull(1n)).toBe("subscription_cancelled");
  });
});

describe("classify", () => {
  test("status errors map to the reasons doc 03 acts on", () => {
    expect(classify({ InstructionError: [2, { Custom: 1 }] }).kind).toBe("insufficient_funds");
    expect(classify({ InstructionError: [1, { Custom: 400 }] }).kind).toBe("ceiling_reached");
    expect(classify({ InstructionError: [1, { Custom: 508 }] }).kind).toBe("subscription_cancelled");
    expect(classify({ InstructionError: [0, { Custom: 136 }] }).kind).toBe("stale_authority");
    expect(classify("InsufficientFundsForFee").kind).toBe("transient");
    expect(classify(new Error("Transaction simulation failed: Blockhash not found")).kind).toBe("transient");
    expect(classify(new Error("something else")).kind).toBe("unknown");
  });
});

/** Rules read in the program's source (see the comment in fake-chain.ts), which the real chain enforces. */
describe("FakeChain: subscribing again with the same wallet", () => {
  async function setup() {
    const chain = new FakeChain();
    const plan = chain.createPlan({ owner: "m", amount: 10n * U, periodHours: 1 });
    const wallet = chain.wallet(50n * U);
    const activate = async (closeExisting?: { reason: "expired" | "abandoned"; payer: string }) => {
      const b = await chain.buildActivation({ plan, subscriber: wallet, firstPull: 2n * U, closeExisting });
      const r = await chain.send(await chain.cosign(chain.walletSign(b.transaction, wallet), b.message, wallet, b.lastValidBlockHeight));
      return r.ok ? "ok" : r.error.code;
    };
    expect(await activate()).toBe("ok");
    return { chain, wallet, activate, payer: chain.pullerAddress, record: await chain.findSubscriptionAddress(plan.address, wallet) };
  }

  test("a record in place blocks it (517), and one still running cannot be closed (510)", async () => {
    const { chain, activate, payer, record } = await setup();
    expect(await activate()).toBe(517);
    expect(await activate({ reason: "expired", payer })).toBe(510);
    chain.cancel(record);
    expect(await activate({ reason: "expired", payer })).toBe(510); // until its period ends
    chain.advance(3_600_000);
    expect(await activate()).toBe(517);
    expect(await activate({ reason: "expired", payer })).toBe("ok");
    expect(await chain.getSubscription(record)).toMatchObject({ expiresAt: null, amountPulledInPeriod: 2n * U });
  });

  test("an abandoned record can be closed by the wallet that paid for it, a live one cannot (130)", async () => {
    const { chain, wallet, activate, payer, record } = await setup();
    expect(await activate({ reason: "abandoned", payer })).toBe(130);
    chain.closeAuthority(wallet);
    expect(await activate({ reason: "abandoned", payer })).toBe("ok");
    expect((await chain.getSubscription(record))!.initId).toBe((await chain.getAuthority(wallet))!.initId);
  });
});
