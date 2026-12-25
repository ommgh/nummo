/**
 * Agent payments (milestone M4, doc 03 "Agent payments: x402 and MPP").
 *
 * The merchant's app forwards a request's method, URL and payment headers.
 * `pay` (POST /v1/pay) serves one request, deciding in this order:
 *
 *   1. The caller has a balance: the merchant named the customer, or the request
 *      carries a spend key or a wallet's sign-in. Track the usage and serve.
 *   2. The request carries no valid payment: answer with the 402 challenge,
 *      offering both x402 (`exact`) and MPP (`charge`). Someone spending a
 *      balance that has run out is told where to buy more instead.
 *   3. The request carries a payment: verify and settle it, then record it as
 *      an invoice, a payment and a usage event against the customer, or against
 *      the paying wallet when the caller was not identified.
 *
 * `topUp` (POST /v1/topups/pay) sells a pack of credits with the same payment
 * and hands a new wallet the spend key for it (docs/guide/agent-credits.md).
 *
 * Every payment is written down as an intent before it is settled, and marked
 * recorded in the transaction that puts it in the ledger. Whatever goes wrong in
 * between, `reconcile` or the buyer's own retry finishes it from the chain.
 *
 * Verification and settlement are Solana's own `@solana/pay-kit`, running in
 * process: the puller wallet pays the network fee as the operator, so the agent
 * needs only USDC. We do not run a facilitator for anyone else.
 */

import { createHmac } from "node:crypto";
import { createPayKit, Signer, Store, usd, type PayKit } from "@solana/pay-kit";
import { formatBaseUnits, formatQty, qty } from "@usenummo/core";
import {
  type BalanceView,
  type Db,
  type Env,
  type IntentDetails,
  type IntentOffer,
  type PaidTopUpResult,
  type PaidUsageResult,
  type PaymentIntentRow,
  type Scope,
  type SpendKeyRow,
  type TrackResult,
  type UnresolvedIntent,
  check,
  claimIntent,
  customerExists,
  dropIntent,
  findUsage,
  getIntent,
  issueWalletKey,
  listUnresolvedIntents,
  noteIntentSigned,
  NummoError,
  quotePayPerUse,
  quoteTopUp,
  recordPaidTopUp,
  recordPaidUsage,
  reserveIntent,
  resolveSpendKey,
  SPEND_KEY_PREFIX,
  topUpOfferFor,
  updateIntent,
  walletCustomerId,
} from "@usenummo/db";
import { keyBytes } from "@usenummo/settlement";
import { GIVE_UP_MS, transactionState, transferAuthority } from "./chain.ts";
import { type Credential, credentialOf, lower, reportingSigner } from "./credential.ts";
import { signInExtension, verifySignIn } from "./siwx.ts";
import { pgPendingStore, pgStore } from "./store.ts";

export { transferAuthority } from "./chain.ts";
export { credentialOf, reportingSigner } from "./credential.ts";
export { signInMessage, type SignInFields } from "./siwx.ts";
export { pgPendingStore, pgStore } from "./store.ts";

/** The part of pay-kit this module uses, so tests can stand in for the chain. */
export type PaymentGate = Pick<PayKit, "requirePayment">;

export type ForwardedRequest = {
  method: string;
  url: string;
  /** The request's headers. Only payment, spend key and sign-in headers matter. */
  headers: Record<string, string>;
};

type Forwarded = {
  request: ForwardedRequest;
  featureId: string;
  /** The merchant's customer, when the caller is signed in. A spend key or a wallet sign-in comes before it. */
  customerId?: string;
  /** Shown to the payer in the challenge. */
  description?: string;
  /** The merchant's public origin. Wallet sign-in is refused without it, because it must name this site. */
  publicUrl?: string;
};

export type PayInput = Forwarded & {
  /** Units of the feature this request uses. Default 1. */
  value?: string;
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  /** Where the merchant sells credits, named to callers who run out. */
  creditsUrl?: string;
};

export type TopUpPayInput = Forwarded & {
  /** Base units to spend. Default: the top-up's `min`. */
  amount?: bigint;
};

/** An HTTP response for the merchant's app to send as it is. */
export type RawResponse = { status: number; headers: Record<string, string>; body: string };

export type PayOutcome =
  | { status: "allowed"; customerId: string; event: TrackResult | null; headers: Record<string, string> }
  | {
      /**
       * Not served. `response` is usually the 402 to send as it is; it is a 401
       * for a bad key or sign-in, a 403 for an exceeded budget, and a 409 while a
       * payment is still being confirmed.
       */
      status: "payment_required";
      response: RawResponse;
      price: { featureId: string; value: string; amount: string; payTo: string } | null;
    }
  /** `event` is null only if the payment settled but could not be recorded (see `reconcile`). */
  | { status: "paid"; customerId: string; event: PaidUsageResult | null; headers: Record<string, string> };

export type Purchase = {
  id: string;
  /** `pending`: the payment is not confirmed yet. Send the same request again to finish it. */
  status: "completed" | "pending";
  featureId: string;
  quantity: string;
  amount: string;
  transaction: string | null;
};

export type TopUpOutcome =
  | { status: "payment_required"; response: RawResponse; price: { featureId: string; quantity: string; amount: string; payTo: string } | null }
  | {
      status: "completed";
      purchase: Purchase;
      /** Null when the pack was bought earlier, for a customer the merchant named: the payment does not prove who is asking now. */
      customerId: string | null;
      balance: { featureId: string; remaining: string } | null;
      /** The spend key, shown this once. Null unless this payment made the wallet a customer. */
      key: string | null;
      replayed: boolean;
      headers: Record<string, string>;
    }
  | { status: "pending"; purchase: Purchase }
  /** No payment: a wallet that has paid here before signed in for a new key. */
  | { status: "signed_in"; customerId: string; balance: { featureId: string; remaining: string }; key: string };

/** Whether the request carries an x402 or MPP payment credential. */
export function hasPaymentCredential(headers: Record<string, string>): boolean {
  return credentialOf(headers) !== null;
}

type Caller = { via: "key" | "wallet" | "merchant" | "nobody"; customerId?: string; key?: SpendKeyRow; wallet?: string };

type Settlement =
  | { state: "refused"; response: RawResponse }
  | { state: "used"; intent: PaymentIntentRow | null; owed: boolean }
  | { state: "pending"; intent: PaymentIntentRow }
  /** `first`: this request settled it, rather than finding it settled by an earlier one. */
  | { state: "settled"; intent: PaymentIntentRow; signature: string; wallet?: string; headers: Record<string, string>; first: boolean };

async function responseOf(res: Response): Promise<RawResponse> {
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): RawResponse {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers }, body: JSON.stringify(body) };
}

/** Add fields to a challenge's JSON body. The headers are what x402 and MPP clients read, and they stay as they are. */
function withFields(r: RawResponse, fields: Record<string, unknown>): RawResponse {
  try {
    const body = JSON.parse(r.body) as Record<string, unknown>;
    const { "content-length": _, ...headers } = r.headers;
    return { ...r, headers, body: JSON.stringify({ ...body, ...fields }) };
  } catch {
    return r; // pay-kit's page for browsers
  }
}

/** What a spend key or a sign-in can get wrong: the caller's mistake, so the caller is told, not the merchant. */
const CALLER_ERRORS = new Set(["invalid_key", "invalid_sign_in", "forbidden", "budget_exceeded"]);

function refusal(e: unknown): { status: "payment_required"; response: RawResponse; price: null } {
  if (!(e instanceof NummoError) || !CALLER_ERRORS.has(e.code)) throw e;
  const headers: Record<string, string> = e.status === 401 ? { "www-authenticate": "Bearer" } : {};
  const { code, message, details } = e;
  return { status: "payment_required", price: null, response: jsonResponse(e.status, { error: { code, message, ...(details ? { details } : {}) } }, headers) };
}

function purchaseOf(i: PaymentIntentRow, status: Purchase["status"], transaction = i.signature): Purchase {
  return { id: i.id, status, featureId: i.featureId, quantity: formatQty(qty(i.quantity)), amount: formatBaseUnits(i.amount), transaction };
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

export class AgentPayments {
  private readonly db: Db;
  private readonly gates: Partial<Record<Env, PaymentGate>>;
  private readonly rpcUrls: Partial<Record<Env, string>>;

  /**
   * `rpcUrls` lets the payer of an MPP payment be read from its transaction
   * (pay-kit does not report it), and a payment that was interrupted be looked up.
   */
  constructor(db: Db, gates: Partial<Record<Env, PaymentGate>>, rpcUrls: Partial<Record<Env, string>> = {}) {
    this.db = db;
    this.gates = gates;
    this.rpcUrls = rpcUrls;
  }

  /** Whether agent payments are configured for an environment. */
  enabled(env: Env): boolean {
    return !!this.gates[env];
  }

  /** Serve one request: from a balance, or for a payment. */
  async pay(scope: Scope, input: PayInput): Promise<PayOutcome> {
    try {
      return await this.serve(scope, input);
    } catch (e) {
      return refusal(e);
    }
  }

  /** Sell a pack of credits for one payment. */
  async topUp(scope: Scope, input: TopUpPayInput): Promise<TopUpOutcome> {
    try {
      return await this.sell(scope, input);
    } catch (e) {
      return refusal(e);
    }
  }

  // ---------------------------------------------------------------- one request

  private async serve(scope: Scope, input: PayInput): Promise<PayOutcome> {
    const value = input.value ?? "1";
    const { featureId, idempotencyKey, properties } = input;
    const caller = await this.caller(scope, input);
    const { customerId } = caller;
    const credential = credentialOf(input.request.headers);

    if (!credential && customerId) {
      const r = await check(this.db, scope, {
        customerId,
        featureId,
        requiredBalance: value,
        sendEvent: true,
        idempotencyKey,
        properties,
        keyId: caller.key?.id,
      });
      const left = r.balances.at(-1);
      if (r.allowed) return { status: "allowed", customerId, event: r.event ?? null, headers: left ? { "x-balance-remaining": left.balance } : {} };
      if (caller.via !== "merchant") return this.short(scope, input, caller, left);
    }
    if (!credential && caller.via === "wallet") return this.short(scope, input, caller);
    if (credential && customerId && idempotencyKey) {
      // The same call again: its first answer stands, and this payment is not taken.
      const prior = await findUsage(this.db, scope, customerId, idempotencyKey);
      if (prior) return "paid" in prior ? { status: "paid", customerId, event: prior, headers: {} } : { status: "allowed", customerId, event: prior, headers: {} };
    }

    let quote;
    try {
      quote = await quotePayPerUse(this.db, scope, featureId, value);
    } catch (e) {
      if (!(e instanceof NummoError) || e.code !== "pay_per_use_not_available") throw e;
      // Nothing is for sale to a stranger: the merchant's config is missing a price, so tell the merchant.
      if (!customerId && !(await topUpOfferFor(this.db, scope, featureId))) throw e;
      return this.short(scope, input, caller);
    }
    const price = { featureId, value: quote.value, amount: formatBaseUnits(quote.amount), payTo: quote.payTo };
    const ask = this.asker(scope, input, quote.amount, quote.payTo, input.description ?? `${quote.value} ${featureId}`);
    if (!credential) return { status: "payment_required", price, response: await ask.challenge() };

    const s = await this.settle(scope, credential, ask, {
      kind: "pay_per_use",
      customerId: customerId ?? null,
      featureId,
      quantity: quote.value,
      amount: quote.amount,
      payTo: quote.payTo,
      details: { idempotencyKey, properties },
    });
    const alreadyUsed = async (): Promise<PayOutcome> => ({
      status: "payment_required",
      price,
      response: withFields(await ask.challenge(), { code: "payment_already_used", detail: "this payment has already been used; make a new one" }),
    });
    if (s.state === "refused") return { status: "payment_required", price, response: s.response };
    if (s.state === "pending") {
      const error = { code: "payment_pending", message: "the payment is not confirmed yet; send this same request again, and do not pay again" };
      return { status: "payment_required", price, response: jsonResponse(409, { error, transaction: s.intent.signature }, { "retry-after": "5" }) };
    }
    if (s.state === "used") {
      const sameCall = idempotencyKey !== undefined && (s.intent?.details as IntentDetails | null)?.idempotencyKey === idempotencyKey;
      const payer = s.intent && (s.intent.customerId ?? (s.intent.wallet && walletCustomerId(s.intent.wallet)));
      if (!payer || s.intent?.kind !== "pay_per_use" || !(s.owed || sameCall)) return alreadyUsed();
      const event = (await findUsage(this.db, scope, payer, `pay:${s.intent.signature}`)) ?? (sameCall ? await findUsage(this.db, scope, payer, idempotencyKey) : null);
      return { status: "paid", customerId: payer, event: event as PaidUsageResult | null, headers: {} };
    }

    const served = (s.intent.details as IntentDetails | null)?.served === true;
    let event: PaidUsageResult;
    try {
      event = await this.recordUsage(s.intent, s.signature, s.wallet, true);
    } catch (e) {
      // The money moved, so the caller is served, once. The intent stays open for reconcile.
      console.error(`agent payment ${s.signature} (${s.intent.protocol}, ${s.intent.amount} base units) settled but was not recorded:`, e);
      await updateIntent(this.db, s.intent.id, { status: "settled", error: messageOf(e), details: { ...(s.intent.details as IntentDetails), served: true } }).catch(() => {});
      if (served) return alreadyUsed();
      const payer = s.intent.customerId ?? (s.wallet ? walletCustomerId(s.wallet) : "unknown");
      return { status: "paid", customerId: payer, event: null, headers: s.headers };
    }
    // Paid for something before intents were kept, or served when recording it failed.
    if (served || event.replayed) return alreadyUsed();
    return { status: "paid", customerId: event.customerId, event, headers: s.headers };
  }

  /**
   * A refusal that says where to buy more. It never carries an x402 or MPP
   * challenge: a client that answered one would pay for a single request, and an
   * MPP client would replace the spend key in `Authorization` doing it.
   */
  private async short(scope: Scope, input: PayInput, caller: Caller, left?: BalanceView): Promise<PayOutcome> {
    const offer = await topUpOfferFor(this.db, scope, input.featureId);
    const url = input.creditsUrl ?? null;
    const how = offer ? `; buy ${offer.featureId}${url ? ` with POST ${url}` : ""}` : "";
    const body = {
      error: { code: "insufficient_balance", message: `not enough ${input.featureId} left${how}` },
      ...(left ? { balance: { featureId: left.featureId, remaining: left.balance } } : {}),
      ...(offer ? { topUp: { method: "POST", url, ...offer } } : {}),
    };
    const headers: Record<string, string> = left ? { "x-balance-remaining": left.balance } : {};
    if (caller.via === "nobody" && input.publicUrl) {
      const challenge = {
        x402Version: 2,
        error: body.error.message,
        resource: { url: new URL(new URL(input.request.url).pathname, input.publicUrl).toString() },
        accepts: [],
        extensions: signInExtension(scope.env, input.publicUrl, input.request.url),
      };
      headers["payment-required"] = Buffer.from(JSON.stringify(challenge)).toString("base64");
      return { status: "payment_required", price: null, response: jsonResponse(402, { ...challenge, ...body }, headers) };
    }
    return { status: "payment_required", price: null, response: jsonResponse(402, body, headers) };
  }

  // ---------------------------------------------------------------- credit packs

  private async sell(scope: Scope, input: TopUpPayInput): Promise<TopUpOutcome> {
    const { featureId } = input;
    const caller = await this.caller(scope, input);
    const credential = credentialOf(input.request.headers);
    if (!credential && caller.wallet) {
      const issued = await issueWalletKey(this.db, scope, caller.wallet, featureId);
      if (issued) return { status: "signed_in", ...issued };
    }
    const quote = await quoteTopUp(this.db, scope, featureId, input.amount);
    const { quantity, payTo, offer } = quote;
    const price = { featureId, quantity, amount: formatBaseUnits(quote.amount), payTo };
    const ask = this.asker(scope, input, quote.amount, payTo, input.description ?? `${quantity} ${featureId}`);
    const topUp = { featureId, quantity, amount: price.amount, min: offer.min, max: offer.max };
    if (!credential) return { status: "payment_required", price, response: withFields(await ask.challenge(), { topUp }) };

    const s = await this.settle(scope, credential, ask, { kind: "topup", customerId: caller.customerId ?? null, featureId, quantity, amount: quote.amount, payTo });
    if (s.state === "refused") return { status: "payment_required", price, response: withFields(s.response, { topUp }) };
    if (s.state === "pending") return { status: "pending", purchase: purchaseOf(s.intent, "pending") };
    if (s.state === "used") {
      if (s.intent?.kind !== "topup" || s.intent.featureId !== featureId) {
        const used = { code: "payment_already_used", detail: "this payment has already been used; make a new one", topUp };
        return { status: "payment_required", price, response: withFields(await ask.challenge(), used) };
      }
      // The transaction is public, so seeing it again proves nothing about the sender: no key and no balance.
      const customerId = s.intent.customerId === null && s.intent.wallet ? walletCustomerId(s.intent.wallet) : null;
      return { status: "completed", purchase: purchaseOf(s.intent, "completed"), customerId, balance: null, key: null, replayed: true, headers: {} };
    }

    let r: PaidTopUpResult;
    try {
      r = await this.recordTopUp(s.intent, s.signature, s.wallet, s.first);
    } catch (e) {
      console.error(`credit purchase ${s.intent.id} (${s.signature}, ${s.intent.amount} base units) settled but was not recorded:`, e);
      await updateIntent(this.db, s.intent.id, { status: "settled", error: messageOf(e) }).catch(() => {});
      return { status: "pending", purchase: purchaseOf(s.intent, "pending", s.signature) };
    }
    const { customerId, key, balance } = r;
    const mine = !r.replayed && s.first;
    return {
      status: "completed",
      purchase: purchaseOf(s.intent, "completed", s.signature),
      customerId: mine || s.intent.customerId === null ? customerId : null,
      balance: mine ? balance : null,
      key,
      replayed: !mine,
      headers: s.headers,
    };
  }

  // ---------------------------------------------------------------- shared

  /** Who is asking. A spend key or a sign-in that does not hold is refused before any payment is looked at. */
  private async caller(scope: Scope, input: Forwarded): Promise<Caller> {
    const h = lower(input.request.headers);
    // Two places, because an MPP payment needs `Authorization` for itself.
    const secret = [/^bearer\s+(\S+)$/i.exec(h.authorization ?? "")?.[1], h["x-api-key"]].find((k) => k?.startsWith(SPEND_KEY_PREFIX));
    if (secret) {
      const key = await resolveSpendKey(this.db, scope, secret);
      return { via: "key", customerId: key.customerId, key };
    }
    const signIn = h["sign-in-with-x"];
    if (signIn) {
      const wallet = await verifySignIn(this.db, scope, signIn, input.publicUrl);
      const id = walletCustomerId(wallet);
      // Any keypair can sign in. Only one that has paid is a customer, or each would be a new free plan.
      return { via: "wallet", wallet, customerId: (await customerExists(this.db, scope, id)) ? id : undefined };
    }
    return input.customerId ? { via: "merchant", customerId: input.customerId } : { via: "nobody" };
  }

  /** pay-kit, asked for one price: `settle` with the payment headers, `challenge` without. */
  private asker(scope: Scope, input: Forwarded, amount: bigint, payTo: string, description: string) {
    const gate = this.gates[scope.env];
    if (!gate) {
      throw new NummoError(
        "settlement_unavailable",
        `agent payments are not configured for the ${scope.env} environment (set NUMMO_${scope.env.toUpperCase()}_PULLER_KEY)`,
      );
    }
    const { method, url, headers } = input.request;
    const h = lower(headers);
    const pass = (names: string[]) => Object.fromEntries(names.filter((n) => h[n]).map((n) => [n, h[n]!]));
    const plain = pass(["accept", "content-type"]);
    const payment = pass(["payment-signature", "x-payment"]);
    if (/^payment\s/i.test(h.authorization ?? "")) payment.authorization = h.authorization!;
    const require = (headers: Record<string, string>) =>
      gate.requirePayment(new Request(url, { method, headers }), () => ({ amount: usd(formatBaseUnits(amount)), payTo, description }));
    return {
      settle: () => require({ ...plain, ...payment }),
      challenge: async () => {
        const r = await require(plain);
        if ("respond" in r) return responseOf(r.respond);
        if (r.status !== 402) throw new Error("the payment gate accepted a request with no payment");
        return responseOf(r.response);
      },
    };
  }

  /** Settle a payment, or find out what became of it when an earlier request already tried. */
  private async settle(scope: Scope, credential: Credential, ask: ReturnType<AgentPayments["asker"]>, offer: Omit<IntentOffer, "protocol">): Promise<Settlement> {
    const reserved = await reserveIntent(this.db, scope, credential.hash, { protocol: credential.protocol, ...offer });
    if (reserved.state === "busy") return { state: "pending", intent: reserved.intent };
    if (reserved.state === "used") return reserved;
    const { intent } = reserved;

    const settled = async (signature: string, first: boolean, wallet = intent.wallet ?? undefined, headers = {}): Promise<Settlement> => ({
      state: "settled",
      intent,
      signature,
      wallet: wallet ?? (await this.payerOf(scope.env, signature)),
      headers,
      first,
    });

    if (intent.signature) {
      // It was signed and probably sent. Only the chain knows the rest; sending it again would tell us less.
      const state = intent.status === "settled" ? "landed" : await this.stateOf(intent);
      if (state === "landed") return settled(intent.signature, false);
      await updateIntent(this.db, intent.id, state === "failed" ? { status: "failed", error: "the transaction failed or expired" } : {});
      return state === "failed" ? { state: "refused", response: await ask.challenge() } : { state: "pending", intent };
    }

    let refused: RawResponse | undefined;
    let error: unknown;
    let paid: { signature: string; payer?: string; headers: Record<string, string> } | undefined;
    try {
      const r = await ask.settle();
      if ("respond" in r) refused = await responseOf(r.respond);
      else if (r.status === 402) refused = await responseOf(r.response);
      else {
        paid = { signature: r.payment.transaction, payer: r.payment.payer, headers: { ...r.payment.settlementHeaders } };
        Object.assign(paid.headers, await r.settle());
      }
    } catch (e) {
      error = e;
    }
    if (paid) {
      await updateIntent(this.db, intent.id, { status: "settled", signature: paid.signature, wallet: paid.payer || null }, { keepLease: true });
      return settled(paid.signature, true, paid.payer || undefined, paid.headers);
    }

    const now = await getIntent(this.db, intent.id);
    if (!now?.signature) {
      // Refused on inspection. Nothing was signed, so nothing can have been sent.
      if (reserved.created) await dropIntent(this.db, intent.id);
      else await updateIntent(this.db, intent.id, { status: "failed", error: error ? messageOf(error) : "refused" });
      if (error) throw error;
      return { state: "refused", response: refused! };
    }
    const why = error ? messageOf(error) : refused!.body;
    const state = await this.stateOf(now);
    if (state === "landed") return settled(now.signature, true);
    // pay-kit simulates after signing and sends only if that worked, so a failed simulation never left here.
    const unsent = /simulation/i.test(why) && !/already.{0,6}processed/i.test(why);
    if (state === "failed" || unsent) {
      await updateIntent(this.db, intent.id, { status: "failed", error: why.slice(0, 500), ...(unsent ? { signature: null } : {}) });
      return { state: "refused", response: refused ?? (await ask.challenge()) };
    }
    await updateIntent(this.db, intent.id, { error: why.slice(0, 500) });
    return { state: "pending", intent: now };
  }

  private async stateOf(intent: PaymentIntentRow): Promise<"landed" | "failed" | "unknown"> {
    const rpcUrl = this.rpcUrls[intent.env];
    if (!rpcUrl || !intent.signature) return "unknown";
    return transactionState(rpcUrl, intent.signature, intent.createdAt).catch(() => "unknown" as const);
  }

  private async payerOf(env: Env, signature: string): Promise<string | undefined> {
    const rpcUrl = this.rpcUrls[env];
    return rpcUrl ? transferAuthority(rpcUrl, signature).catch(() => undefined) : undefined;
  }

  private recordUsage(i: PaymentIntentRow, signature: string, wallet: string | undefined, served: boolean) {
    const { idempotencyKey, properties } = (i.details ?? {}) as IntentDetails;
    return recordPaidUsage(this.db, { orgId: i.orgId, env: i.env }, {
      customerId: i.customerId ?? undefined,
      wallet,
      featureId: i.featureId,
      value: i.quantity,
      amount: i.amount,
      signature,
      protocol: i.protocol as "x402" | "mpp",
      idempotencyKey,
      properties,
      intent: { id: i.id, served },
    });
  }

  private recordTopUp(i: PaymentIntentRow, signature: string, wallet: string | undefined, issueKey: boolean) {
    const { featureId, quantity, amount, customerId } = i;
    return recordPaidTopUp(
      this.db,
      { orgId: i.orgId, env: i.env },
      { intentId: i.id, customerId, wallet, featureId, quantity, amount, signature, protocol: i.protocol as "x402" | "mpp", issueKey },
    );
  }

  /** Payments that may have moved money and are not in the ledger. */
  unresolved(scope?: Scope): Promise<UnresolvedIntent[]> {
    return listUnresolvedIntents(this.db, scope);
  }

  /**
   * Finish what a crash or a timeout left open: record payments the chain has,
   * and close those it does not. Safe to run at any time and from any instance.
   */
  async reconcile(scope?: Scope): Promise<{ recorded: number; failed: number; unresolved: number }> {
    const out = { recorded: 0, failed: 0, unresolved: 0 };
    for (const open of await this.unresolved(scope)) {
      const intent = open.inProgress ? null : await claimIntent(this.db, open.id);
      if (!intent) {
        out.unresolved++;
        continue;
      }
      try {
        out[await this.finish(intent)]++;
      } catch (e) {
        console.error(`payment intent ${intent.id} could not be reconciled:`, e);
        await updateIntent(this.db, intent.id, { error: messageOf(e) });
        out.unresolved++;
      }
    }
    return out;
  }

  private async finish(i: PaymentIntentRow): Promise<"recorded" | "failed" | "unresolved"> {
    if (!i.signature && Date.now() - i.createdAt.getTime() > GIVE_UP_MS) {
      await updateIntent(this.db, i.id, { status: "failed", error: "it was never signed" });
      return "failed";
    }
    const state = i.status === "settled" ? "landed" : await this.stateOf(i);
    if (state === "landed") {
      const wallet = i.wallet ?? (await this.payerOf(i.env, i.signature!));
      if (i.kind === "topup") await this.recordTopUp(i, i.signature!, wallet, false);
      // Unless it was served when it was paid, the caller is still owed the answer: their retry gets it.
      else await this.recordUsage(i, i.signature!, wallet, (i.details as IntentDetails | null)?.served === true);
      return "recorded";
    }
    await updateIntent(this.db, i.id, state === "failed" ? { status: "failed", error: "the transaction failed or expired" } : {});
    return state === "failed" ? "failed" : "unresolved";
  }
}

// ------------------------------------------------------------------ configuration

const NETWORK = { test: "devnet", live: "mainnet" } as const;
const DEFAULT_RPC = { test: "https://api.devnet.solana.com", live: "https://api.mainnet-beta.solana.com" } as const;
const USDC = { test: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", live: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" } as const;

/**
 * What a payer may make the puller spend on a transaction's network fee, at most
 * 12,000 lamports. pay-kit already holds MPP payments to these compute limits;
 * its x402 defaults allow 500 times the price and any number of signatures.
 */
const X402_LIMITS = { maxComputeUnits: 200_000, maxPriorityFeeMicroLamports: 10_000, maxRequiredSignatures: 2 };

/**
 * Build the payment gates from the same variables as settlement (see
 * packages/settlement/src/chains.ts): per environment E in TEST and LIVE,
 * NUMMO_E_PULLER_KEY (required), NUMMO_E_RPC_URL and NUMMO_E_MINT. The puller
 * is the operator that pays network fees. Agent payments settle in USDC only, so
 * an environment with another mint is left out.
 *
 * NUMMO_MPP_SECRET binds MPP challenges to their contents. When unset it is
 * derived from the puller key, which is stable across restarts and replicas.
 */
export async function agentPaymentsFromEnv(db: Db, env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = console.warn) {
  const gates: Partial<Record<Env, PaymentGate>> = {};
  const rpcUrls: Partial<Record<Env, string>> = {};
  const replayStore = pgStore(db);
  const onSigned = async (messageHash: string, signature: string) => {
    if (!(await noteIntentSigned(db, messageHash, signature))) console.error(`signed ${signature}, which no payment intent covers`);
  };
  for (const e of ["test", "live"] as const) {
    const E = e.toUpperCase();
    const key = env[`NUMMO_${E}_PULLER_KEY`];
    if (!key) continue;
    const mint = env[`NUMMO_${E}_MINT`] ?? USDC[e];
    if (mint !== USDC[e]) {
      warn(`${e}: agent payments are off, because they settle in USDC and NUMMO_${E}_MINT is ${mint}`);
      continue;
    }
    const secret = keyBytes(key);
    const mppSecret = env.NUMMO_MPP_SECRET ?? createHmac("sha256", Buffer.from(secret)).update(`nummo mpp challenge binding ${e}`).digest("hex");
    rpcUrls[e] = env[`NUMMO_${E}_RPC_URL`] ?? DEFAULT_RPC[e];
    gates[e] = await createPayKit({
      network: NETWORK[e],
      rpcUrl: rpcUrls[e],
      accept: ["x402", "mpp"],
      stablecoins: ["USDC"],
      operator: { signer: reportingSigner((await Signer.bytes(secret)).signer, onSigned), feePayer: true },
      x402: { ...X402_LIMITS, pendingSettlementStore: pgPendingStore(db) },
      mpp: { challengeBindingSecret: mppSecret, realm: env.NUMMO_MPP_REALM ?? "nummo" },
      replayStore,
      preflight: false,
    });
  }
  return new AgentPayments(db, gates, rpcUrls);
}

export { Store };
