# Billing flows

What happens to a customer, and what your backend calls. All examples use the TypeScript SDK; every call has a REST equivalent listed in [doc 04](../04-api-and-config.md).

```ts
import { Nummo } from "@usenummo/sdk";
const nummo = new Nummo(); // NUMMO_SECRET_KEY, NUMMO_API_URL
```

## Gating and metering

```ts
const { allowed } = await nummo.check({ customerId, featureId: "premium_message", sendEvent: true });
if (!allowed) return upgradePrompt();
```

`check` with `sendEvent: true` checks and records usage in one call. Use `check` then `track` when the cost is known only afterwards, or a lock (`check` with `lock`, then `balances.finalize`) when it must be reserved first. The SDK fails open if the API is unreachable and resends queued usage exactly once.

## AI model calls

```ts
const ok = await nummo.checkTokens({ customerId, model: "claude-sonnet-5-5", usage: { input: promptTokens, output: maxTokens } });
if (!ok.allowed) return upgradePrompt();
const res = await callModel();
await nummo.trackTokens({
  customerId,
  model: "claude-sonnet-5-5",
  usage: { input: res.usage.input_tokens, output: res.usage.output_tokens, cachedInput: res.usage.cache_read_input_tokens },
  idempotencyKey: res.id,
});
```

`trackTokens` records one usage event per kind of token at the model's credit rate ([pricing config](pricing-config.md#per-model-token-pricing)), in one transaction; an idempotency key covers all of them. `checkTokens` converts the whole call into one requirement against the shared balance.

## Agents paying per request

```ts
const gate = nummo.paywall({
  featureId: "premium_message",
  identify: (req) => sessionUserId(req),   // your signed-in user, or undefined for an agent
});

app.post("/agent/chat", gate.hono(), handler);                       // Hono
export const POST = gate.fetch(async (req, grant) => Response.json(...)); // Next.js route handlers, Workers, Bun
const r = await gate.check(request);                                   // anything with web Requests
```

For each request:

1. A signed-in customer with the balance is served from it, and the usage is tracked. No payment.
2. Anyone else gets `402 Payment Required` offering both x402 (`exact`, the `PAYMENT-REQUIRED` header) and MPP (`charge`, `WWW-Authenticate: Payment`), at the `payPerUse` price.
3. A request carrying a payment is verified and settled, then served, with the receipt header added to your response. Your puller wallet pays the network fee, so the agent needs only USDC.

A paid request is recorded like any other payment: an invoice of kind `pay_per_use`, a payment with its transaction signature and protocol, and a usage event. It belongs to the signed-in customer if there is one, otherwise to the paying wallet as customer `wallet:<address>`, which starts on no plan. Those customers appear in the dashboard beside your subscribers, marked "Agent". A credential is accepted once: a replayed x402 or MPP payment gets a new 402.

An agent that calls often can buy credits once and spend them without a transaction per call: see [agent credits](agent-credits.md).

Only payment and spending headers reach nummo (`payment-signature`, `x-payment`, `sign-in-with-x`, `accept`, and `authorization` or `x-api-key` when they hold a payment or a nummo spend key), never your own tokens. If nummo is unreachable, a signed-in customer is served (fail open, unless the feature is in `failClosed`) and an agent gets a 503.

Verification and settlement use Solana's own [`@solana/pay-kit`](https://github.com/solana-foundation/pay-kit), in the nummo API process; nummo does not run a facilitator for anyone else. Payments settle in USDC only. `apps/demo/src/agent.ts` is a working agent: `node src/agent.ts <keypair.json> 4` pays the demo four times, alternating x402 and MPP, with spend limits (this origin, devnet, 0.05 USDC a payment).

## Subscribing

```ts
const { checkoutUrl } = await nummo.attach({ customerId, planId: "pro", successUrl });
```

A free plan attaches at once. A paid plan returns a checkout link. There the customer connects a wallet and signs one transaction: it creates the on-chain subscription at the plan's ceiling and pays the first base fee. Fees and rent are paid by your puller wallet, so the customer needs USDC and no SOL.

With `discountCode` the code is applied for them; otherwise they can type one at checkout. See [discount codes](#discount-codes) and [trials](#trials).

## Autopay charges

If you already compute your own bills, use nummo only to collect them. Give the customer an [autopay plan](pricing-config.md#autopay-plans) with `attach`. The checkout says that nothing is charged now and the most you can charge per period; they sign once. Then:

```bash
curl -X POST $NUMMO_API_URL/v1/charges -H "Authorization: Bearer $NUMMO_SECRET_KEY" -H "Content-Type: application/json" -d '{
  "customerId": "user_123",
  "amount": "12500000",
  "description": "Invoice 1042",
  "idempotencyKey": "inv-1042",
  "metadata": { "invoice": "1042" }
}'
# 201 { "id": "ch_...", "status": "queued", "amount": "12.5", ... }
```

`amount` in the request is in base units (12500000 is 12.5 USDC); amounts in responses are decimal USDC. The description is what the customer sees on their receipt.

| Call | What it does |
| --- | --- |
| `POST /v1/charges` | Queue a charge. The worker collects it on its next pass, one pull per subscription and pass. |
| `GET /v1/charges/:id` | One charge, with its payment or the last failure. |
| `GET /v1/charges?customerId=&status=` | Newest first, in pages. |
| `POST /v1/charges/:id/void` | Drop a charge that has not been collected. Refused with 409 `charge_not_voidable` once it is paid, failed or on its way to the chain. |
| `GET /v1/customers/:id/autopay` | `cap`, `used`, `queued` and `remaining` this period, when it `resetsAt`, and whether the wallet's balance covers what is queued and what remains. `autopay` is null until the customer has signed. |

A charge is `queued`, `processing` (its transaction is out), `retrying` (a pull failed), then `succeeded`, `failed` or `voided`.

**The limit.** A charge must fit in what is left of the cap: the cap, less what was collected this period, less every charge still waiting. One that does not is refused whole with 409 `ceiling_exceeded` and `details: { remaining, cap, used, queued, resetsAt }`; charge the smaller amount, or wait for `resetsAt`. A charge accepted just before a period ends may be collected in the next one, and then counts there.

**Safe to repeat.** Sending the same `idempotencyKey` with the same body returns the first charge. With a different body it is refused with `idempotency_conflict`.

**Refusals.** `autopay_not_available` with `details.reason`: `not_signed`, `past_due` (an earlier charge is failing) or `ending` (the customer cancelled and the end is less than a minute away).

**Failures.** A pull that fails is retried like any other ([failed payments](#failed-payments)). If the last retry fails, the autopay ends, its waiting charges become `failed`, and the customer has to sign again. After a cancellation you can still charge until the period ends.

You get `payment.succeeded` and `payment.failed` with `kind: "charge"` and `chargeId`.

## Discount codes

```ts
await nummo.attach({ customerId, planId: "pro", discountCode: "LAUNCH20" });
```

A [code from your config](pricing-config.md#discount-codes) lowers the base fee for its number of periods and shows as its own line on each invoice. `preview` accepts `discountCode` too and returns the amount due with it. A customer can use each code once.

A code that cannot be used is refused with 409 `discount_not_available` and `details.reason`: `unknown`, `expired`, `plan` (not for this plan), `used` (by this customer), `limit` (all redemptions taken) or `scheduled` (it cannot apply to this change). A redemption is taken when the customer signs, not when the link is made. If the last one goes while a checkout is open, the page shows the full price and asks the customer to sign again; nobody is charged a price they did not see.

On an upgrade, the credit for unused time is worked out from what the customer really paid, after the discount. A discount with periods left moves to the new plan if it covers that plan, without counting as another use.

## Trials

A plan with a [`trial`](pricing-config.md#trials) gives its features as soon as the customer signs, and pulls nothing until the trial ends. Checkout and the portal show the date and amount of the first charge.

| Moment | What happens |
| --- | --- |
| Checkout | The customer signs the subscription; no money moves. `subscription.activated` carries `trialEndsAt` and `firstCharge: { at, amount }`. |
| 3 days before the end, or halfway through a trial shorter than 6 days | `subscription.trial_ending`, once, with the same fields. Not sent if they have cancelled. |
| The trial's end | The first charge: the base fee, less any discount, for what is left of the period. |
| They cancel first | Nothing is ever charged. The plan stays on until the trial's end, then they fall back to the default plan. |

Overage and automatic top-ups are off during a trial: usage stops at the included amount. A plan change made during a trial takes effect when the trial ends.

A customer gets one trial, and a wallet one trial of each plan, whichever customer uses it. When the wallet has had one, the checkout page says so and shows the normal price to sign. A trial applies when subscribing, not when changing from another paid plan.

The on-chain subscription of a cancelled trial stays open until its period ends, because that is when the program closes it. nummo pulls nothing from it, `nummo verify` lists it as a notice and not as drift, and the same wallet can subscribe to that plan again only after it closes.

## Changing plans

Call `attach` with the new plan. `preview` tells you first what will happen:

```ts
const p = await nummo.preview({ customerId, planId: "team" });
// { change: "upgrade", dueNow: "45.5", credit: "4.5", effectiveAt: now, signatureRequired: true }
```

| Change | When | What the customer does |
| --- | --- | --- |
| Upgrade: the new plan costs at least as much per hour | Now | Signs once at checkout: subscribe to the new plan, pay its base fee less a credit for the unused part of the current period, and cancel the old plan. |
| Downgrade: cheaper, or to a free plan | At the end of the current period | Nothing now. At the period end a free plan starts at once; a paid one becomes a checkout to sign (shown in the portal), and the customer is on the default plan until they sign. |
| The current plan again | — | Cancels a scheduled downgrade. |

Why not instant downgrades or merchant-side cancels? Ending an on-chain subscription immediately needs the merchant's key, which nummo's server never holds, and a new subscription's periods start when it is signed. After an upgrade the old subscription stops granting credits at once but stays open until its period ends, so overage already used on it can still be collected; it is never renewed.

Changes are refused (`plan_change_blocked`) while a payment on the current plan is failing or still being collected.

## Top-ups

```ts
const { checkoutUrl, quantity } = await nummo.topUp({ customerId, featureId: "credits", amount: usdc("10") });
```

A one-off purchase at the price in your config: the customer signs a plain transfer, and the balance is granted when it confirms. Automatic top-ups need no call: they are pulled from the subscription when the balance drops below the plan's threshold, within the ceiling the customer already signed.

## The customer portal

```ts
const { url } = await nummo.portal({ customerId, returnUrl: "https://app.example.com/settings" });
```

Create a link each time a signed-in customer opens billing; it lasts an hour. The portal shows the plan, the on-chain ceiling, when it renews, usage with plan and purchased credits apart, and receipts with a link to each transaction. The customer can change plans, buy credits, and cancel or resume, signing with their own wallet.

## Failed payments

When a pull fails for lack of USDC the subscription becomes `past_due`, keeps its entitlements, and cannot accrue overage. Retries follow `NUMMO_RETRY_SCHEDULE` (default 1, 6, 24 and 72 hours after the first failure). If the last one fails the subscription ends and the customer falls back to the default plan. A period that passes unpaid cannot be charged later: that is how the on-chain program works.

## Webhooks

```ts
const { endpoint } = await nummo.webhooks.set("https://app.example.com/hooks/nummo"); // keep endpoint.secret
```

Events are signed (`X-Nummo-Signature`, checked with `verifyWebhook` from the SDK) and retried with backoff. The full list is in [doc 04](../04-api-and-config.md#webhook-events); the ones M3 added are `subscription.change_scheduled`, `subscription.canceled` with `reason: "replaced"` after an upgrade, `subscription.ended` with `next` when a scheduled plan takes over, and `kind: "topup"` on `invoice.finalized` and `payment.succeeded`.

`payment.succeeded` and `payment.failed` carry the invoice's `kind`: `activation`, `renewal`, `overage`, `topup`, `pay_per_use` or `charge`. For an [autopay charge](#autopay-charges) they also carry its `chargeId`. `subscription.trial_ending` is sent before a [trial](#trials) ends.

## Checking the books

`nummo verify` (or `GET /v1/verify`) compares every published plan and live subscription with the chain: terms, wallet, cancellation, period start, and the amount collected this period against what the program counted. It exits 1 on drift. Run it after anything unusual, and in a scheduled job.
