# Agent credits

An agent buys a pack of credits with one x402 or MPP payment, no account and no browser, then spends them call by call. A call that spends credits makes no transaction: it carries a key, or a wallet signature. Use this when an agent calls you often; for one-off calls, [paying per request](billing-flows.md#agents-paying-per-request) needs less.

## Sell them

Price the credits in the [pricing config](pricing-config.md) with `topUps`, and set `payTo` unless you have published a plan:

```ts
topUps: [{ feature: "credits", price: usdc("1"), per: 100, min: usdc("1"), max: usdc("100") }],
payTo: "YourMerchantWa11et...",
```

```ts
const publicUrl = "https://api.example.com"; // your own address, never the request's Host

const gate = nummo.paywall({ featureId: "premium_message", publicUrl, creditsUrl: "/credits" });
app.post("/credits", nummo.creditStore({ featureId: "credits", publicUrl }).hono());
app.post("/agent/chat", gate.hono(), handler);
```

`publicUrl` turns on wallet sign-in. `creditsUrl` tells a caller who runs out where to buy more. Outside Hono, use `creditStore(...).fetch` or `.check(request)`. With `identify`, a purchase by your signed-in user goes to that customer; otherwise it belongs to `wallet:<address>`.

## Buy and spend

```ts
import { ClientPermissions, PayKitClient, usd } from "@solana/pay-kit/client";

const permissions = ClientPermissions.builder()
  .allowOrigin("https://api.example.com").onlyNetwork("devnet").maxAmountPerPayment(usd("5")).build();
const wallet = await PayKitClient.builder().signer(signer).network("devnet")
  .rpcUrl("https://api.devnet.solana.com").permissions(permissions).build();

const res = await wallet.fetch("https://api.example.com/credits?amount=5", { method: "POST" });
const { key, balance } = await res.json(); // store the key: it is shown once
```

```bash
curl -i https://api.example.com/agent/chat -H "Authorization: Bearer $KEY" -d '{"message":"hi"}'
# X-Balance-Remaining: 490
```

`amount` is in USDC and defaults to the smallest pack. The wallet needs USDC only; your puller pays the network fee. To add to the same balance later, buy again with the key in `X-Api-Key` (an MPP payment needs `Authorization` for itself).

A wallet gets a key with its first purchase. It gets none (`key: null`) if it already has a balance or a working key here, or if the purchase went to a customer from `identify`; that wallet can sign in for one, below.

[`apps/demo/src/agent-credits.ts`](../../apps/demo/src/agent-credits.ts) is a complete buyer: it stores its key, refills when low, and never spends more than its cap.

| Answer | Meaning | What the agent does |
| --- | --- | --- |
| 200 from `/credits` | Bought | Store `key`, spend |
| 202 from `/credits`, 409 `payment_pending` elsewhere | Sent, not confirmed yet | Send the same request with the same payment again. Do not pay again |
| 402 `insufficient_balance` | Too few credits | Buy at `topUp.url`; `topUp` has the price, `min` and `max` |
| 401 `invalid_key`, `invalid_sign_in` | Unknown, revoked or expired key; bad signature | Get a new key, or sign again |
| 403 `budget_exceeded` | The key's own limit, not the balance | Wait for `resetsAt`, or ask the owner. Paying does not help |
| 503 | nummo is unreachable | Retry. With a payment, resend the same one |

Resending a payment never buys twice. A new payment always buys another pack.

## Keys with budgets

Make keys yourself for a customer's agents, teammates or jobs:

```ts
const { id, key } = await nummo.keys.create({
  customerId: "user_123",
  name: "research agent",
  features: ["premium_message"],            // default: every feature
  maxPerRequest: 50,
  budget: { amount: 1000, window: "day" },  // hour, day, week, month or total
  expiresAt: new Date("2027-06-30"),
});
await nummo.keys.list({ customerId: "user_123" }); // what each has spent, never the keys themselves
await nummo.keys.revoke(id);                       // takes effect at once
```

Limits count credits for features that draw from a credit system, and the feature's own units otherwise. A key cannot run up overage unless you pass `allowOverage: true`. Limits cannot be changed; make a new key and revoke the old one.

The `paywall` reads keys from the request. Elsewhere, pass `key` or `keyId` to `check` (with or without a lock), `track`, `checkTokens` or `trackTokens`:

```ts
try {
  const { allowed } = await nummo.check({ customerId: "user_123", featureId: "premium_message", keyId: id, sendEvent: true });
} catch (e) {
  if (e instanceof NummoApiError && e.code === "budget_exceeded") return tooMuch(e.details); // { limit, window, spent, requested, resetsAt }
  throw e;
}
```

`check` and `track` refuse a key that is over budget. `trackTokens`, `POST /v1/track/batch` and finalizing a lock record work already done, so they count it and never refuse: check first.

## Signing in with a wallet

A wallet can prove who it is with x402's `sign-in-with-x` instead of a key. On `/credits` it gets a new key for its balance, without paying; on a paywalled route it spends the balance directly. The 402 lists it under `extensions["sign-in-with-x"]`, with a `domain`, `uri`, `nonce` and times to use. The wallet signs this text (Ed25519):

```
api.example.com wants you to sign in with your Solana account:
<address>

URI: https://api.example.com/credits
Version: 1
Chain ID: <the chainId without "solana:">
Nonce: <nonce>
Issued At: <issuedAt>
Expiration Time: <expirationTime>
```

and sends `SIGN-IN-WITH-X: <base64 of the JSON fields domain, address, uri, version, chainId, type, nonce, issuedAt, expirationTime, signature>`, with the signature in base58 and `chainId` in full. A signature works once, for 5 minutes, on your `publicUrl` only. For many calls, a key is simpler.

## When something fails

- **A call with a key is never served while nummo is unreachable**, even for features that fail open: nothing could enforce its budget. The caller gets a 503.
- **A retried call is charged twice** unless you name it: `paywall({ idempotencyKey: (req) => req.headers.get("idempotency-key") ?? undefined })`. A retry is then served without a second charge, even if the first took the last credit.
- **Payments left open.** Each payment is written down before it is sent. If the process dies or the network does not confirm in time, resending the payment finishes it. Otherwise the worker checks the chain every minute and grants what was paid for; `POST /v1/pay/reconcile` does it at once. `GET /v1/pay/unresolved` lists what is still open.
