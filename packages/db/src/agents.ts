/**
 * Milestone M4 in the ledger: requests paid on the spot over x402 or MPP, and
 * per-model token tracking.
 *
 * A paid request is recorded like any other money the merchant receives: an
 * invoice of kind `pay_per_use`, a payment carrying the transaction signature,
 * and a usage event, against a customer. When the caller was not identified by
 * the merchant, the customer is the paying wallet (`wallet:<address>`), so
 * agents show up in the same customer list as subscribers.
 *
 * A credit pack bought the same way (`recordPaidTopUp`) is an invoice of kind
 * `topup` with a grant instead of a usage event, and the first one a wallet buys
 * comes with a spend key (./spend-keys.ts).
 */

import { and, eq, inArray } from "drizzle-orm";
import { type TokenKind, TOKEN_KINDS } from "@usenummo/config";
import { divCeil, formatBaseUnits, formatQty, poolBalance, poolsFor, qty, type Qty, topUpQuantity } from "@usenummo/core";
import type { Db, Scope } from "./client.ts";
import { NummoError } from "./errors.ts";
import { newId } from "./ids.ts";
import { check, type CheckResult, type TrackResult, trackInCtx } from "./operations.ts";
import { customers, customerWallets, invoiceLines, invoices, payments, usageEvents } from "./schema.ts";
import { type CustomerCtx, inCustomerTx } from "./snapshot.ts";
import { emit } from "./subscriptions.ts";
import { grantTopUp, loadEnvSettings, topUpDestination } from "./billing.ts";
import { loadCatalog } from "./catalog.ts";
import { updateIntent } from "./payment-intents.ts";
import { hasLiveKey, insertSpendKey, type KeyRef } from "./spend-keys.ts";

// ------------------------------------------------------------------ pay per use

export type PayPerUseQuote = {
  featureId: string;
  /** Units of the feature this request uses. */
  value: string;
  /** What the request costs, in base units. */
  amount: bigint;
  /** The merchant wallet the payment goes to. */
  payTo: string;
};

/** The customer id for a wallet that paid without being identified by the merchant. */
export function walletCustomerId(wallet: string): string {
  return `wallet:${wallet}`;
}

/** What `value` units of a pay-per-use feature cost now, and where the money goes. */
export async function quotePayPerUse(db: Db, scope: Scope, featureId: string, value: string): Promise<PayPerUseQuote> {
  const { payPerUse } = await loadEnvSettings(db, scope);
  const price = payPerUse.find((p) => p.feature === featureId);
  if (!price) {
    throw new NummoError("pay_per_use_not_available", `${featureId} cannot be paid for per request; add it to payPerUse in the pricing config`);
  }
  let units: Qty;
  try {
    units = qty(value);
  } catch {
    throw new NummoError("invalid_request", "value must be a decimal string with up to 9 places");
  }
  if (units <= 0n) throw new NummoError("invalid_request", "value must be greater than 0");
  const payTo = await topUpDestination(db, scope);
  if (!payTo) throw new NummoError("pay_per_use_not_available", "no merchant wallet to pay: set payTo in the pricing config, or publish a plan");
  // Rounded up to the next base unit, like overage (doc 05, money maths).
  const amount = divCeil(units * BigInt(price.price), qty(price.per));
  return { featureId, value: formatQty(units), amount: amount > 0n ? amount : 1n, payTo };
}

export type PaidUsageInput = {
  /** The merchant's customer, when the caller was identified. Otherwise the paying wallet becomes the customer. */
  customerId?: string;
  wallet?: string;
  featureId: string;
  value: string;
  amount: bigint;
  signature: string;
  protocol: "x402" | "mpp";
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  /** The payment intent this settles; marked recorded in the same transaction. */
  intent?: { id: string; served: boolean };
};

export type PaidUsageResult = TrackResult & {
  paid: { protocol: "x402" | "mpp"; signature: string; amount: string; wallet: string | null; invoiceId: string };
};

export type PaidTransfer = { amount: bigint; signature: string; protocol: "x402" | "mpp"; wallet?: string };

/**
 * The customer behind a payment: the one the merchant named, or the paying
 * wallet. A wallet customer starts on no plan: it pays for what it uses, and a
 * free plan's grant would be free credits for every new wallet.
 */
async function payingCustomer(db: Db, scope: Scope, customerId: string | undefined, wallet: string | undefined): Promise<string> {
  if (customerId) return customerId;
  if (!wallet) throw new NummoError("invalid_request", "a payment needs a customer id or the paying wallet");
  const id = walletCustomerId(wallet);
  await db
    .insert(customers)
    .values({ ...scope, id, name: `Agent ${wallet.slice(0, 4)}…${wallet.slice(-4)}` })
    .onConflictDoNothing();
  return id;
}

/** The paid invoice, the payment and their webhooks for money that has already moved. */
async function recordTransfer(ctx: CustomerCtx, kind: "topup" | "pay_per_use", t: PaidTransfer, line: { featureId: string; quantity: string }) {
  const { tx, scope, customerId, now } = ctx;
  if (t.wallet) {
    await tx.insert(customerWallets).values({ ...scope, customerId, address: t.wallet, verifiedAt: now }).onConflictDoNothing();
  }
  const invoiceId = newId("inv");
  await tx.insert(invoices).values({
    id: invoiceId,
    ...scope,
    customerId,
    subscriptionId: null,
    kind,
    periodStart: now,
    total: t.amount,
    amountPaid: t.amount,
    status: "paid",
    paidAt: now,
  });
  await tx.insert(invoiceLines).values({ id: newId("il"), invoiceId, kind, ...line, amount: t.amount });
  await tx.insert(payments).values({
    id: newId("pay"),
    ...scope,
    customerId,
    subscriptionId: null,
    invoiceId,
    signature: t.signature,
    amount: t.amount,
    protocol: t.protocol,
    wallet: t.wallet ?? null,
    status: "confirmed",
  });
  const common = { invoiceId, subscriptionId: null, customerId, kind, ...line };
  await emit(tx, scope, "invoice.finalized", { ...common, total: formatBaseUnits(t.amount) });
  await emit(tx, scope, "payment.succeeded", {
    ...common,
    protocol: t.protocol,
    wallet: t.wallet ?? null,
    amount: formatBaseUnits(t.amount),
    signature: t.signature,
  });
  return invoiceId;
}

/**
 * Record a request that was paid on the spot: invoice, payment and usage event
 * in one customer transaction. The usage does not draw on any balance: it was
 * paid for. Recording the same signature twice returns the first result.
 */
export async function recordPaidUsage(db: Db, scope: Scope, input: PaidUsageInput): Promise<PaidUsageResult> {
  const customerId = await payingCustomer(db, scope, input.customerId, input.wallet);
  const paymentKey = `pay:${input.signature}`;
  return inCustomerTx(
    db,
    scope,
    customerId,
    async (ctx) => {
      const eventUnder = async (customer: string, keys: string[]) => {
        const [ev] = await ctx.tx
          .select({ result: usageEvents.result })
          .from(usageEvents)
          .where(and(eq(usageEvents.orgId, scope.orgId), eq(usageEvents.env, scope.env), eq(usageEvents.customerId, customer), inArray(usageEvents.idempotencyKey, keys)));
        return ev?.result as PaidUsageResult | undefined;
      };
      const [prevPayment] = await ctx.tx.select().from(payments).where(eq(payments.signature, input.signature));
      if (prevPayment) {
        const ev = await eventUnder(prevPayment.customerId, [paymentKey, ...(input.idempotencyKey ? [input.idempotencyKey] : [])]);
        if (!ev) throw new NummoError("invalid_request", "this payment was already recorded");
        if (input.intent) await updateIntent(ctx.tx, input.intent.id, { status: "recorded", signature: input.signature, error: null });
        return { ...ev, replayed: true };
      }
      const f = ctx.catalog.features.get(input.featureId);
      if (!f || f.type !== "metered") throw new NummoError("feature_not_found", `metered feature ${input.featureId} not found`);

      const value = formatQty(qty(input.value));
      const invoiceId = await recordTransfer(ctx, "pay_per_use", input, { featureId: f.id, quantity: value });
      const id = newId("evt");
      const result: PaidUsageResult = {
        id,
        customerId,
        featureId: f.id,
        value,
        deducted: [],
        overage: null,
        unabsorbed: "0",
        replayed: false,
        paid: { protocol: input.protocol, signature: input.signature, amount: formatBaseUnits(input.amount), wallet: input.wallet ?? null, invoiceId },
      };
      // A second payment under a used idempotency key is still money received: record it under its own key.
      const taken = input.idempotencyKey ? await eventUnder(customerId, [input.idempotencyKey]) : undefined;
      await ctx.tx.insert(usageEvents).values({
        id,
        ...scope,
        customerId,
        featureId: f.id,
        value,
        properties: { ...(input.properties ?? {}), paid: { protocol: input.protocol, signature: input.signature } },
        idempotencyKey: input.idempotencyKey && !taken ? input.idempotencyKey : paymentKey,
        occurredAt: ctx.now,
        result,
      });
      if (input.intent) {
        const { idempotencyKey, properties } = input;
        await updateIntent(ctx.tx, input.intent.id, {
          status: "recorded",
          signature: input.signature,
          wallet: input.wallet ?? null,
          error: null,
          details: { idempotencyKey, properties, served: input.intent.served },
        });
      }
      return result;
    },
    { create: !!input.customerId },
  );
}

/** The usage recorded for a customer under an idempotency key, if any. */
export async function findUsage(db: Db, scope: Scope, customerId: string, idempotencyKey: string): Promise<TrackResult | PaidUsageResult | null> {
  const [ev] = await db
    .select({ result: usageEvents.result })
    .from(usageEvents)
    .where(and(eq(usageEvents.orgId, scope.orgId), eq(usageEvents.env, scope.env), eq(usageEvents.customerId, customerId), eq(usageEvents.idempotencyKey, idempotencyKey)));
  return ev ? { ...(ev.result as TrackResult), replayed: true } : null;
}

/** Whether a customer has been recorded. `check` would create it, which a wallet nobody has paid from must not be. */
export async function customerExists(db: Db, scope: Scope, id: string): Promise<boolean> {
  const [c] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.orgId, scope.orgId), eq(customers.env, scope.env), eq(customers.id, id)));
  return !!c;
}

// ------------------------------------------------------------------ credit packs

export type TopUpOffer = {
  featureId: string;
  /** USDC for `per` units, and the smallest and largest purchase in USDC. */
  price: string;
  per: string;
  min: string;
  max: string;
};

/** The top-up that adds to a feature's balance: its own, or its credit system's. Null when none is for sale. */
export async function topUpOfferFor(db: Db, scope: Scope, featureId: string): Promise<TopUpOffer | null> {
  const { topUps } = await loadEnvSettings(db, scope);
  if (!topUps.length) return null;
  const credit = (await loadCatalog(db, scope)).creditRates.get(featureId)?.creditFeatureId;
  const t = topUps.find((x) => x.feature === featureId) ?? topUps.find((x) => x.feature === credit);
  if (!t) return null;
  const usdc = (v: string) => formatBaseUnits(BigInt(v));
  return { featureId: t.feature, price: usdc(t.price), per: t.per, min: usdc(t.min), max: usdc(t.max) };
}

export type TopUpQuote = { featureId: string; quantity: string; amount: bigint; payTo: string; offer: TopUpOffer };

/** What `amount` base units buy of a feature now, the smallest purchase by default. */
export async function quoteTopUp(db: Db, scope: Scope, featureId: string, amount?: bigint): Promise<TopUpQuote> {
  const { topUps } = await loadEnvSettings(db, scope);
  const t = topUps.find((x) => x.feature === featureId);
  const offer = t && (await topUpOfferFor(db, scope, featureId));
  if (!t || !offer) throw new NummoError("topup_not_available", `${featureId} cannot be topped up; add it to topUps in the pricing config`);
  const pay = amount ?? BigInt(t.min);
  if (pay < BigInt(t.min) || pay > BigInt(t.max)) {
    throw new NummoError("invalid_request", `a top-up of ${featureId} is between ${offer.min} and ${offer.max} USDC`);
  }
  const payTo = await topUpDestination(db, scope);
  if (!payTo) throw new NummoError("topup_not_available", "no merchant wallet to pay: set payTo in the pricing config, or publish a plan");
  return { featureId, quantity: formatQty(topUpQuantity(pay, { price: BigInt(t.price), per: qty(t.per) })), amount: pay, payTo, offer };
}

function balanceIn(ctx: CustomerCtx, featureId: string): Qty {
  if (!ctx.catalog.features.has(featureId)) return 0n;
  const own = poolsFor(ctx.catalog, ctx.snapshot, featureId, ctx.now).find((p) => p.featureId === featureId);
  return own ? poolBalance(own, ctx.now) : 0n;
}

export type PaidTopUpInput = PaidTransfer & {
  intentId: string;
  /** Null: the paying wallet becomes the customer. */
  customerId: string | null;
  featureId: string;
  quantity: string;
  /** False on any path that is not the first answer to the payment: a key is shown once, to whoever paid. */
  issueKey: boolean;
};

export type PaidTopUpResult = {
  customerId: string;
  invoiceId: string;
  balance: { featureId: string; remaining: string };
  /** A new spend key, when this payment made the wallet a customer. */
  key: string | null;
  /** The transfer was in the ledger already; nothing was granted. */
  replayed: boolean;
};

/**
 * Record a credit pack that has been paid for: invoice, payment, grant and, for
 * a wallet's first pack, a spend key, in one customer transaction. One transfer
 * grants once: `payments.signature` is unique.
 *
 * No key is made when the wallet already holds a balance or a working key.
 * Whoever sends the payment would get to spend that too, and a payment header is
 * not proof of owning the wallet. SIGN-IN-WITH-X is (packages/agents).
 */
export async function recordPaidTopUp(db: Db, scope: Scope, input: PaidTopUpInput): Promise<PaidTopUpResult> {
  const customerId = await payingCustomer(db, scope, input.customerId ?? undefined, input.wallet);
  return inCustomerTx(
    db,
    scope,
    customerId,
    async (ctx) => {
      const [prev] = await ctx.tx.select().from(payments).where(eq(payments.signature, input.signature));
      if (prev) {
        await updateIntent(ctx.tx, input.intentId, { status: "recorded", error: null });
        return { customerId: prev.customerId, invoiceId: prev.invoiceId!, balance: { featureId: input.featureId, remaining: formatQty(balanceIn(ctx, input.featureId)) }, key: null, replayed: true };
      }
      const before = balanceIn(ctx, input.featureId);
      const isNew = !input.customerId && ctx.snapshot.grants.every((g) => g.remaining === 0n) && !(await hasLiveKey(ctx.tx, scope, customerId, ctx.now));
      const quantity = formatQty(qty(input.quantity));
      const invoiceId = await recordTransfer(ctx, "topup", input, { featureId: input.featureId, quantity });
      await grantTopUp(ctx, input.featureId, quantity, invoiceId);
      const key = input.issueKey && isNew ? (await insertSpendKey(ctx.tx, scope, { customerId, name: "Issued with a credit purchase" })).key : null;
      await updateIntent(ctx.tx, input.intentId, { status: "recorded", signature: input.signature, wallet: input.wallet ?? null, error: null });
      return { customerId, invoiceId, balance: { featureId: input.featureId, remaining: formatQty(before + qty(quantity)) }, key, replayed: false };
    },
    { create: !!input.customerId },
  );
}

/** A new spend key for a wallet that has proven itself, with what it can spend. Null when the wallet has never paid here. */
export async function issueWalletKey(db: Db, scope: Scope, wallet: string, featureId: string) {
  const customerId = walletCustomerId(wallet);
  if (!(await customerExists(db, scope, customerId))) return null;
  return inCustomerTx(
    db,
    scope,
    customerId,
    async (ctx) => {
      const { key } = await insertSpendKey(ctx.tx, scope, { customerId, name: "Issued to a signed-in wallet" });
      return { customerId, key, balance: { featureId, remaining: formatQty(balanceIn(ctx, featureId)) } };
    },
    { create: false },
  );
}

// ------------------------------------------------------------------ per-model token pricing

export type TokenUsage = Partial<Record<TokenKind, string>>;

async function modelFeatures(db: Db, scope: Scope, model: string) {
  const { models } = await loadEnvSettings(db, scope);
  const m = models.find((x) => x.id === model);
  if (!m) throw new NummoError("model_not_found", `model ${model} has no price; add it to models in the pricing config`);
  return m;
}

function tokenQty(v: string | undefined, kind: string): Qty {
  if (v === undefined) return 0n;
  let q: Qty;
  try {
    q = qty(v);
  } catch {
    throw new NummoError("invalid_request", `${kind} must be a decimal string`);
  }
  if (q < 0n) throw new NummoError("invalid_request", `${kind} must not be negative`);
  return q;
}

export type TrackTokensInput = KeyRef & {
  customerId: string;
  model: string;
  usage: TokenUsage;
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  occurredAt?: Date;
};

/**
 * Track one model call's tokens: one usage event per kind of token, each on the
 * model's feature for that kind, in one customer transaction. The idempotency
 * key, when given, is suffixed with the kind (`<key>:input`).
 */
export async function trackTokens(db: Db, scope: Scope, input: TrackTokensInput) {
  const m = await modelFeatures(db, scope, input.model);
  const events: { kind: TokenKind; featureId: string; value: Qty }[] = [];
  for (const kind of TOKEN_KINDS) {
    const v = tokenQty(input.usage[kind], kind);
    if (input.usage[kind] !== undefined && !m.features[kind]) {
      throw new NummoError("invalid_request", `model ${input.model} has no price for ${kind} tokens`);
    }
    if (v > 0n) events.push({ kind, featureId: m.features[kind]!, value: v });
  }
  if (events.length === 0) throw new NummoError("invalid_request", "usage has no tokens");
  return inCustomerTx(db, scope, input.customerId, async (ctx) => {
    const results: (TrackResult & { kind: TokenKind })[] = [];
    for (const e of events) {
      const r = await trackInCtx(ctx, {
        featureId: e.featureId,
        value: formatQty(e.value),
        idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:${e.kind}` : undefined,
        properties: { ...(input.properties ?? {}), model: input.model, tokens: e.kind },
        occurredAt: input.occurredAt,
        keyId: input.keyId,
        key: input.key,
      });
      results.push({ ...r, kind: e.kind });
    }
    return { customerId: input.customerId, model: input.model, events: results };
  });
}

/**
 * May this customer make this model call? The tokens are converted to the
 * output feature's units at the model's credit rates, so one check covers
 * input and output together.
 */
export async function checkTokens(
  db: Db,
  scope: Scope,
  input: KeyRef & { customerId: string; model: string; usage: TokenUsage },
): Promise<CheckResult & { model: string }> {
  const m = await modelFeatures(db, scope, input.model);
  const catalogRates = await rateMap(db, scope, m);
  let credits = 0n; // in Qty units of credits, scaled
  for (const kind of TOKEN_KINDS) {
    const v = tokenQty(input.usage[kind], kind);
    if (v === 0n) continue;
    const rate = catalogRates.get(kind);
    if (rate === undefined) throw new NummoError("invalid_request", `model ${input.model} has no price for ${kind} tokens`);
    credits += v * rate; // scaled by 1e18
  }
  const outRate = catalogRates.get("output")!;
  // Output-token equivalent of the whole call, rounded up.
  const required = divCeil(credits, outRate);
  const { customerId, keyId, key } = input;
  const r = await check(db, scope, { customerId, keyId, key, featureId: m.features.output, requiredBalance: formatQty(required) });
  return { ...r, model: input.model };
}

async function rateMap(db: Db, scope: Scope, m: { features: Partial<Record<TokenKind, string>> }) {
  const catalog = await loadCatalog(db, scope);
  const out = new Map<TokenKind, Qty>();
  for (const kind of TOKEN_KINDS) {
    const fid = m.features[kind];
    const r = fid ? catalog.creditRates.get(fid) : undefined;
    if (r) out.set(kind, r.rate);
  }
  if (!out.has("output")) throw new NummoError("invalid_config", "the model's output feature has no credit rate");
  return out;
}
