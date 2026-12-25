/**
 * The request bodies the API accepts. The routes in app.ts parse with these,
 * /openapi.json describes the /v1 ones (./openapi.ts), and the MCP tools take
 * their inputs from them (./mcp.ts), so there is one definition of each.
 */

import { z } from "zod";
import { configDocSchema } from "@usenummo/config";

export const decimal = z.string().regex(/^\d+(\.\d{1,9})?$/, "a non-negative decimal string with up to 9 places");
/** Amounts in requests are integer strings of token base units (doc 04): "10000000" is 10 USDC. */
const baseUnits = z
  .string()
  .regex(/^\d{1,20}$/, "an integer string of token base units")
  .describe('An integer string of USDC base units: "10000000" is 10 USDC.');
const id = z.string().min(1).max(255);
const customerId = id.describe("Your own id for the customer, such as a user or team id.");
const featureId = id.describe("A feature id from the pricing config.");
const planId = id.describe("A plan id from the pricing config.");
const planVersion = z.number().int().positive().describe("Defaults to the newest version of the plan.");
const idempotencyKey = id.describe("Repeating a call with the same key records it once.");
const discountCode = z.string().min(1).max(60).describe("A code from `discounts` in the pricing config, in any case.");
const publicUrl = z.url().max(2048).describe("Your app's public origin. Wallet sign-in is refused without it.");
/** Which spend key to charge. Either names it; `key` is for a server that has only the key its caller sent. */
const spendKey = {
  keyId: id.optional().describe("Attribute the usage to this spend key and apply its limits. An exceeded budget is a 403 budget_exceeded."),
  key: z.string().min(1).max(255).optional().describe("The spend key itself, instead of keyId."),
};
const forwarded = z.object({
  method: z.string().min(1).max(16),
  url: z.url().max(4096),
  headers: z.record(z.string(), z.string().max(16_384)).default({}),
});
const props = z.record(z.string(), z.unknown()).optional();

const track = z.object({
  customerId,
  featureId,
  value: decimal.default("1"),
  idempotencyKey: idempotencyKey.optional(),
  properties: props,
  occurredAt: z.iso.datetime().optional(),
  ...spendKey,
});

const tokens = z.object({
  customerId,
  model: z.string().min(1).max(128).describe("A model name from the pricing config's models."),
  usage: z.object({ input: decimal.optional(), output: decimal.optional(), cachedInput: decimal.optional() }),
  idempotencyKey: idempotencyKey.optional(),
  properties: props,
  occurredAt: z.iso.datetime().optional(),
  ...spendKey,
});

export const schemas = {
  check: z.object({
    customerId,
    featureId,
    requiredBalance: decimal.optional().describe("Units the action needs. Defaults to 1; ignored for boolean features."),
    sendEvent: z.boolean().optional().describe("Also track the usage when allowed, in the same call."),
    idempotencyKey: idempotencyKey.optional(),
    properties: props,
    lock: z
      .object({ lockId: id, expiresAt: z.union([z.number().int(), z.iso.datetime()]) })
      .optional()
      .describe("Hold the balance until finalize, or until expiresAt (an ISO time or Unix milliseconds)."),
    ...spendKey,
  }),
  track,
  trackBatch: z.object({ events: z.array(track).min(1).max(1000) }),
  finalize: z.object({
    lockId: id,
    action: z.enum(["confirm", "release"]),
    overrideValue: decimal.optional().describe("The amount really used. Defaults to the amount held."),
    properties: props,
  }),
  attach: z.object({
    customerId,
    planId,
    version: planVersion.optional(),
    successUrl: z.url().optional().describe("Where the checkout sends the customer after paying."),
    skipPayment: z.boolean().optional().describe("Test keys only: activate a paid plan without a payment."),
    discountCode: discountCode.optional(),
  }),
  charge: z.object({
    customerId,
    amount: baseUnits.describe('What to collect, an integer string of USDC base units: "10000000" is 10 USDC.'),
    description: z.string().min(1).max(200).describe("What it is for. The customer sees it in their billing portal."),
    idempotencyKey: id.describe("Your id for this charge, such as an invoice number. Repeating it returns the first charge."),
    metadata: z.record(z.string().max(64), z.string().max(500)).refine((m) => Object.keys(m).length <= 50, "at most 50 keys").optional().describe("Your own notes, returned with the charge."),
  }),
  grant: z.object({
    customerId,
    featureId,
    amount: decimal,
    source: z.enum(["manual", "reward", "topup"]).optional(),
    expiresAt: z.iso.datetime().nullable().optional(),
  }),
  customer: z.object({ name: z.string().nullable().optional(), email: z.email().nullable().optional() }),
  preview: z.object({ customerId, planId, version: planVersion.optional(), discountCode: discountCode.optional() }),
  topup: z.object({ customerId, featureId, amount: baseUnits, successUrl: z.url().optional() }),
  portal: z.object({ customerId, returnUrl: z.url().optional().describe("Where the portal's back link goes.") }),
  portalAction: z.object({ action: z.enum(["cancel", "resume"]), subscriptionId: id, wallet: z.string().min(1).max(64) }),
  portalChange: z.object({ planId: id, confirm: z.boolean().default(false) }),
  portalTopUp: z.object({ featureId: id, amount: baseUnits }),
  publish: z.object({ address: z.string().min(32).max(64).describe("The on-chain plan's address.") }),
  webhook: z.object({ url: z.url() }),
  checkoutTx: z.object({ wallet: z.string().min(1).max(64) }),
  /** The code box on the checkout page; null takes the code off again. */
  checkoutDiscount: z.object({ code: z.string().max(60).nullable() }),
  checkoutSubmit: z.object({ signedTransaction: z.string().min(1).max(4096) }),
  pay: z.object({
    request: forwarded,
    featureId,
    value: decimal.optional(),
    customerId: customerId.optional(),
    idempotencyKey: idempotencyKey.optional(),
    properties: props,
    description: z.string().max(200).optional(),
    publicUrl: publicUrl.optional(),
    creditsUrl: z.url().max(2048).optional().describe("Where you sell credits, named to callers who run out."),
  }),
  topupPay: z.object({
    request: forwarded,
    featureId,
    amount: baseUnits.optional().describe("What to spend, in USDC base units. Defaults to the top-up's min."),
    customerId: customerId.optional(),
    description: z.string().max(200).optional(),
    publicUrl: publicUrl.optional(),
  }),
  key: z.object({
    customerId,
    name: z.string().max(200).nullable().optional(),
    features: z.array(id).min(1).max(100).nullable().optional().describe("Features the key may use. A credit system covers everything drawn from it. Omit for any."),
    maxPerRequest: decimal.nullable().optional().describe("The most one call may use, in credits for a feature drawn from a credit system."),
    budget: z
      .object({ amount: decimal, window: z.enum(["hour", "day", "week", "month", "total"]) })
      .nullable()
      .optional()
      .describe("The most the key may use per UTC calendar window, in the same units."),
    expiresAt: z.iso.datetime().nullable().optional(),
    allowOverage: z.boolean().optional().describe("Let the key run into billed overage. Off by default."),
  }),
  tokens,
  checkTokens: tokens.pick({ customerId: true, model: true, usage: true, keyId: true, key: true }),
  /** PUT /v1/config, parsed by applyConfig: the document `toDocument` from @usenummo/config writes. */
  config: configDocSchema,
};
