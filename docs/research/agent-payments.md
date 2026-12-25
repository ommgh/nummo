# Agents paying for things: what to build next

Researched 25 December 2026. Question: what should nummo build so that paying for AI credits, and agents paying for things, is very easy?

How this was checked: specs, vendor docs and published package source, plus two unpaid calls to live endpoints (OpenRouter and Venice). No payment was made, and none of the proposals below has been prototyped. Statements marked "from code" come from reading source, not from running it. The Visa and Mastercard pages block automated reading, so those entries rest on search excerpts.

## The short answer

Let an agent **buy a credit pack with one x402 or MPP payment, then spend it with a key or a wallet signature and no further transactions**.

- Today every paid call is a transfer that takes 1.2 to 2.9 seconds. A pack needs one transfer; each later call is a database check.
- The two best-known AI examples both do this. [Venice](https://docs.venice.ai/guides/integrations/x402-venice-api) sells credits over x402 on Base and Solana. [OpenRouter](https://openrouter.ai/docs/guides/features/agent-credit-purchases) sells them over MPP, without Solana or x402. Both built it for their own service. We did not check whether other billing products offer it to merchants.
- nummo already has the hard parts: grants, a ledger, reservations, token pricing and a working 402 path. What is missing is a purchase route that needs no browser, and a credential the buyer can spend with.

Before promoting agent payments on mainnet, fix one thing first: a payer can currently make the puller pay a large priority fee ([step 0](#0-harden-the-current-402-path-first)).

## Part 1. What exists today

### x402 v2

A server answers `402` with a `PAYMENT-REQUIRED` header, the client retries with `PAYMENT-SIGNATURE`, and the server returns `PAYMENT-RESPONSE`. All three are base64 JSON ([spec](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md)).

| Scheme | On Solana | On-chain cost | Notes |
|---|---|---|---|
| [`exact`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md) | Yes | 1 transaction per call | What nummo uses |
| [`upto`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/upto/scheme_upto_svm.md) | Yes | 2 per call: escrow the maximum, then settle and refund | Meters one call. Not faster than `exact` |
| [`batch-settlement`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/batch-settlement/scheme_batch_settlement_svm.md) | Yes | 1 to open a channel, then signed vouchers, later claims | What the early "deferred" idea became |
| [`auth-capture`](https://github.com/x402-foundation/x402/tree/main/specs/schemes) | No Solana spec | | |

`upto` and `batch-settlement` on Solana use the [payment-channels program](https://github.com/solana-foundation/payment-channels) (`CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX`).

**Facilitators.** A facilitator verifies and submits payments for a server. [Coinbase's](https://docs.cdp.coinbase.com/x402/seller/facilitator.md) supports `exact`, `upto` and `batch-settlement` on Solana mainnet and devnet: 1,000 free transactions a month, then $0.001 each. nummo verifies in its own process, so it does not need one.

**Extensions that matter here**

- [`sign-in-with-x`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/sign-in-with-x.md) (SIWX): a wallet proves who it is by signing a message. This is x402's answer to sessions: pay once, sign in afterwards.
- [`payment-identifier`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/payment_identifier.md): an idempotency key for payments.
- [`bazaar`](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md): listing metadata inside the 402. It is indexed [by facilitators](https://docs.cdp.coinbase.com/x402/bazaar.md), so a merchant that settles through nummo does not appear in Coinbase's directory automatically.

### MPP

The server sends `WWW-Authenticate: Payment ...`, the client retries with `Authorization: Payment ...`, and the server returns `Payment-Receipt` ([core draft](https://paymentauth.org), [spec repo](https://github.com/tempoxyz/mpp-specs)).

- **`charge`** is one payment per request. nummo offers it.
- **`session`** opens a payment channel once. Each request then carries a signed cumulative voucher, and one settlement closes it ([Solana session draft](https://github.com/tempoxyz/mpp-specs/tree/main/specs/methods/solana)).
- MPP uses the `Authorization` header, which is where API keys normally go. The draft lets a challenge set `header="Payment-Authorization"` to avoid the clash. OpenRouter avoids it by taking its API key in `X-Api-Key`.

### What pay-kit gives us

Installed: `@solana/pay-kit` 0.13.1. Latest on npm: **0.15.1**. Compared by reading both published packages.

| | 0.13.1 | 0.15.1 |
|---|---|---|
| x402 `exact`, MPP `charge` | Yes | Yes |
| x402 `upto` (`usage` gate) | Yes | Yes |
| MPP `session` gate | Yes, but channel state is in memory | Same |
| MPP `subscription` gate | Yes | Yes |
| OpenAPI generator, HTML pay page | Yes | Yes |
| Client with per-payment limits | Yes, default $1 | Yes |
| `payment-identifier` | No | Yes |
| `sign-in-with-x` | **No** | **No** |
| `batch-settlement` gate | No | No |
| Credits, cumulative budgets | No | No |
| Default compute-unit limit on `exact` | None | 400,000 |
| Default signature limit on `exact` | None | 2 |

0.15.1 needs `@solana/kit` 8.5; nummo is on 7.1. `sign-in-with-x` is available separately in [`@x402/extensions`](https://github.com/x402-foundation/x402/tree/main/typescript/packages/extensions) 2.35.0.

### How others sell prepaid credit to agents

| Seller | How to buy | How to spend | Worth copying |
|---|---|---|---|
| [Venice](https://docs.venice.ai/guides/integrations/x402-venice-api) | `POST /x402/top-up`, x402 `exact`, Base or Solana, $5 minimum | Fresh wallet signature per call | No account. `X-Balance-Remaining` header. Balance endpoint with a suggested top-up |
| [OpenRouter](https://openrouter.ai/docs/guides/features/agent-credit-purchases) | `POST /api/v1/credits/purchases`, MPP `charge`, $5 minimum. Needs a key a person created | API key | Separate purchase status. `GET` on the purchase URL returns instructions an agent can read |
| [Browser Use](https://docs.browser-use.com/cloud/guides/x402) (legacy versions) | x402 | Balance tied to the wallet | SDK refuses payments over $1 by default |
| [Porkbun](https://porkbun.com/llms/guides/pay-with-usdc-x402) | x402 top-up or direct purchase | API key | If the purchase fails after payment, the money stays as credit |
| [Mobula](https://docs.mobula.io/guides/x402-agent-topup) | x402, $20 minimum, needs an active plan | API key | Little; the plan requirement keeps new agents out |
| [Bankr](https://docs.bankr.bot) | CLI or chat, `bankr llm credits add 25` | API key | Automatic refill at a threshold. Limits set per key |

Keys work with existing software: an OpenAI-compatible client needs only a base URL and a key. Signatures are safer but need a client that knows SIWX. Support both.

### Discovery

| Place | What a merchant needs |
|---|---|
| [MPP discovery](https://github.com/tempoxyz/mpp-specs/tree/main/specs/extensions) | `GET /openapi.json` over HTTPS, with `x-service-info` and a per-operation `x-payment-info.offers[]` |
| [pay.sh catalog](https://github.com/solana-foundation/pay-skills) | A pull request adding `providers/<operator>/<name>/PAY.md` and `openapi.json`. `pay catalog check` probes the live 402s |
| [Coinbase Agentic Market](https://agentic.market) | `bazaar` metadata, and settlement through Coinbase's facilitator |
| `llms.txt` | A plain guide at the site root. Venice, OpenRouter and Porkbun publish one |

`x402scan` reads OpenAPI first and falls back to `/.well-known/x402`. In every case the live 402 is authoritative.

### Paid MCP tools

| | x402 ([transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/mcp.md)) | MPP ([draft](https://github.com/tempoxyz/mpp-specs/tree/main/specs/extensions/transports)) |
|---|---|---|
| Unpaid | Tool result with `isError: true`; `structuredContent` holds the payment requirements | JSON-RPC error `-32042` with `error.data.challenges` |
| Pay | `params._meta["x402/payment"]` | `params._meta["org.paymentauth/credential"]` |
| Receipt | `result._meta["x402/payment-response"]` | `result._meta["org.paymentauth/receipt"]` |

- **Cloudflare:** [`withX402` and `paidTool`](https://developers.cloudflare.com/agents/tools/payments/x402/charge-for-mcp-tools/), with [MPP](https://developers.cloudflare.com/agents/tools/payments/mpp/) as well.
- **Vercel:** [`x402-mcp`](https://vercel.com/blog/introducing-x402-mcp-open-protocol-payments-for-mcp-tools). npm shows 0.1.1, last changed September 2025. `@x402/mcp` is maintained (2.35.0, December 2026).
- **Stripe:** [machine payments](https://docs.stripe.com/payments/machine.md) over MPP (cards, Tempo, and USDC on Solana) and x402 (Base only). Its [session guide](https://docs.stripe.com/payments/machine/mpp/sessions.md) covers Tempo.
- **Coinbase:** [Wallet MCP](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp.md) finds and pays x402 services from an assistant.

These charge per call or per session. In the docs read, none ties a tool to a prepaid balance shared with the merchant's API and plans. nummo could.

### Agent wallets and spending limits

| Product | Limits offered |
|---|---|
| [Coinbase agent wallets](https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/let-your-agent-pay.md) | Rolling 24-hour budget enforced on the server; no spending until one is set; anything it cannot price is refused |
| [Coinbase SDK `SpendControls`](https://docs.cdp.coinbase.com/sdks/cdp-sdks-v2/typescript/x402/type-aliases/SpendControls.md) | Per payment, cumulative over a window, allowed networks, assets and payees |
| [Privy](https://docs.privy.io/recipes/agent-integrations/agentic-wallets.md) | Policies: amounts, recipients, contracts, time |
| [Crossmint](https://docs.crossmint.com/wallets/guides/signers/scopes.md) | Signer scopes with a resetting limit, recipient list and expiry, including Solana. Its [x402 guide](https://docs.crossmint.com/agents/payment-flows/x402.md) uses Base |
| [Turnkey](https://docs.turnkey.com) | Policy-based signing |
| [Tempo access keys](https://tempo.com/docs/concepts/accounts/access-keys/spending-limits.md) | On-chain limit per token, one-time or periodic |
| [Stripe shared payment tokens](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md) | Scoped access to a customer's card, with usage and expiry limits |
| [Skyfire](https://docs.skyfire.xyz/docs/kyapay-tokens.md) | Signed tokens combining agent identity and payment |
| [AP2](https://cloud.google.com/blog/products/ai-machine-learning/announcing-agents-to-payments-ap2-protocol), [Visa TAP](https://investor.visa.com/news/news-details/2025/Visa-Introduces-Trusted-Agent-Protocol-An-Ecosystem-Led-Framework-for-AI-Commerce/default.aspx), [Mastercard Agent Pay](https://investor.mastercard.com/investor-news/investor-news-details/2026/Mastercard-Launches-Agent-Pay-for-Machines-to-Unlock-Super-Fast-Always-On-Payments/default.aspx) | Proof of what a user authorised, or agent identity. Mostly about cards and shopping |

The common controls are: maximum per payment, budget per time window, allowed recipients, expiry, instant revoke. As Coinbase's page puts it, a budget written in a prompt is not enforced. These products limit what leaves the wallet. None of them can limit how fast an agent burns a balance it already bought, and that is nummo's part.

## Part 2. What to build, ranked

Effort is relative size. **S**: one or two packages, no new tables. **M**: schema, API and SDK together. **L**: new on-chain state and a worker to look after it.

| Rank | Idea | New transaction | New trusted key | Effort |
|---|---|---|---|---|
| 0 | Harden the current 402 path | No | No | S, then M for the upgrade |
| 1 | Buy a credit pack over x402 or MPP | One per pack | No | M |
| 2 | Spend it with a key or a wallet signature | No | A bearer key per buyer, no chain authority | M |
| 3 | Budgets on keys, and child keys | No | No | M |
| 4 | Discovery files generated from the config | No | No | S |
| 5 | Paid MCP tools drawing on the same balance | Only when paying per call | No | M |
| 6 | Client that refills under a budget | One per refill | No; uses the agent's own wallet | S |
| 7 | Metered single calls (`upto`) | Two per call | The puller also signs vouchers | L |
| 8 | Payment channels | Open, claim, close | Depends on design | L |

### 0. Harden the current 402 path first

**Problem.** The puller pays the network fee for agent payments, and the payer chooses the priority fee. From code: nummo passes no `x402` options to pay-kit, and 0.13.1 then sets no compute-unit limit and allows up to 5,000,000 microlamports per unit. At Solana's maximum of 1.4 million units, that is 7,000,000 lamports, or 0.007 SOL (about $0.43 at $61.77 per SOL) per payment. Someone could spend $0.001 to cost the puller $0.43, repeatedly. This was worked out from source and not tested. MPP charges are not affected: pay-kit caps sponsored ones at 200,000 units and 10,000 microlamports.

**Do now**, in `createPayKit` in `packages/agents/src/index.ts`; 0.13.1 already accepts these options:

```ts
x402: {
  maxComputeUnits: 200_000,
  maxPriorityFeeMicroLamports: 10_000,
  maxRequiredSignatures: 2,
  pendingSettlementStore, // shared, backed by Postgres
}
```

- These are the caps pay-kit uses for sponsored MPP. The worst-case priority fee becomes 2,000 lamports. The reference x402 client asks for 20,000 units at 1 microlamport. Test other wallets before shipping, because some choose higher fees.
- `pendingSettlementStore` defaults to memory, so with several API replicas a retried settlement may not be recognised.

**Then** upgrade to 0.15.1. It adds `payment-identifier`, the default limits above, and an [x402 fix](https://github.com/x402-foundation/x402/pull/4550) that refuses transactions listing the fee payer inside a payment instruction. Even 0.15.1's defaults allow 2,000,000 lamports per payment, so keep the explicit caps.

### 1. Buy a credit pack with no browser

**User problem.** An agent has USDC and needs $10 of credits. Today a person must open a checkout page and approve a wallet popup.

**Flow**

1. The merchant mounts one route: `app.post("/credits", nummo.creditStore({ featureId: "ai_credits" }).hono())`.
2. The agent sends `POST /credits` with `{"amount":"10.00"}` and an optional `Idempotency-Key`.
3. nummo checks the amount against `topUps` in the pricing config and returns a 402 offering x402 `exact` and MPP `charge`.
4. The agent pays and retries. Any client that can use `paywall` today can do this.
5. The response gives the purchase, the balance and, for a wallet buyer, a spend key (idea 2).
6. A plain `GET /credits` returns the prices and short instructions, as OpenRouter does.

**Wire format**

Decoded `PAYMENT-REQUIRED` header:

```json
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/credits", "description": "10.00 USD of ai_credits", "mimeType": "application/json" },
  "accepts": [{
    "scheme": "exact",
    "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "amount": "10000000",
    "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "payTo": "<merchant wallet>",
    "maxTimeoutSeconds": 60,
    "extra": { "feePayer": "<puller>" }
  }]
}
```

The client retries with `PAYMENT-SIGNATURE`: base64 of `{x402Version, resource, accepted, payload: {transaction}}`, where `accepted` repeats the chosen option and `transaction` is the partly signed transaction in base64. Devnet is `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. The MPP half is the `charge` challenge nummo already sends. pay-kit builds both.

Suggested response, which is ours to define:

```json
{
  "purchase": { "id": "pur_...", "status": "credited", "amount": "10.00", "transaction": "<signature>" },
  "customerId": "wallet:<address>",
  "balance": { "featureId": "ai_credits", "remaining": "10000" },
  "key": "nummo_ck_live_..."
}
```

**Ledger.** Add `POST /v1/topups/pay` beside `/v1/pay`. After settlement, one customer transaction writes a paid invoice of kind `topup`, its line, the payment row and a grant through the existing `grantTopUp`. This is `recordPaidUsage` with a grant in place of a usage event. The unique payment signature keeps it to one grant per transfer. If recording fails after the money moved, return `202` with a purchase id and retry from a worker; today's code only logs that case.

**Rules that prevent real mistakes**

- **Quote once.** Store the quantity and price with the purchase, so a config change between the 402 and the payment cannot alter it.
- **Never give a key to someone who paid for a named customer.** Anyone may top up `user_123`. That must not let them spend its balance.
- **Never repeat the key when a payment is replayed.** The signed transaction is public once it lands, so a stranger could resend it. Reserve the transaction before settling, give the key only to the request that made the reservation, and let a buyer who lost the response get a new key by signing in (idea 2).
- **`Idempotency-Key` stops a double grant, not a double payment.** A client that signs a second transfer has paid twice. Credit both transfers and say so in the docs.
- **Treat x402's `settlement_pending` as unknown, not failed.** Do not send a new 402 until the first transaction is resolved ([Coinbase guidance](https://docs.cdp.coinbase.com/x402/seller/settlement-pending.md)).

**New transaction:** one per pack. **New trusted key:** none. **Effort:** M.
**Risk:** low technically. Prepaid credit is money the merchant owes in service, so it needs a refund policy. nummo stays non-custodial because USDC goes straight to the merchant.

### 2. Spend the credits with a key or a signature

**User problem.** After buying, the agent should make thousands of calls without a transaction or a wallet prompt.

**Flow A, spend key (default).** Send `Authorization: Bearer nummo_ck_live_...`. `paywall` recognises the prefix, resolves the customer, and checks and tracks usage. It works with any OpenAI-compatible client.

- Store only the SHA-256 hash, as `api_keys` does. Send `Cache-Control: no-store` with the one response that shows the key.
- A spend key can only use its own customer's balance and read it. It is never an organisation secret key.
- Return `X-Balance-Remaining` on each response, the header Venice uses.
- When credits run out, return a 402 with a JSON body that points to `/credits`. Do not add an MPP challenge there: an MPP client would replace `Authorization`, losing the key and paying as an anonymous wallet.

**Flow B, wallet signature (`sign-in-with-x`).** No secret to store or leak, and the way to recover a lost key. The 402 carries:

```json
{
  "accepts": [],
  "extensions": { "sign-in-with-x": {
    "info": {
      "domain": "api.example.com",
      "uri": "https://api.example.com/v1/chat",
      "version": "1",
      "nonce": "a1b2c3d4e5f67890a1b2c3d4e5f67890",
      "issuedAt": "2026-12-25T10:00:00.000Z",
      "expirationTime": "2026-12-25T10:05:00.000Z"
    },
    "supportedChains": [{ "chainId": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "type": "ed25519", "signatureScheme": "siws" }],
    "schema": {}
  } }
}
```

`schema` is shown empty for space. The spec requires a JSON Schema there; `declareSIWxExtension` in `@x402/extensions` fills it in.

The wallet signs this exact UTF-8 text, joined with `\n` and with no newline at the end:

```
api.example.com wants you to sign in with your Solana account:
<base58 address>

URI: https://api.example.com/v1/chat
Version: 1
Chain ID: 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
Nonce: a1b2c3d4e5f67890a1b2c3d4e5f67890
Issued At: 2026-12-25T10:00:00.000Z
Expiration Time: 2026-12-25T10:05:00.000Z
```

- An optional `statement` goes after the first blank line and is followed by another blank line.
- `Chain ID` is the bare genesis hash, without `solana:`.
- `Not Before`, `Request ID` and `Resources` follow in that order when present.

The client sends `SIGN-IN-WITH-X`: base64 JSON of every `info` field plus `address`, `chainId`, `type`, `signatureScheme` and `signature` (base58).

The server must check that:

- `domain` and the origin of `uri` match a **configured** public origin, never the `Host` header;
- `issuedAt` is under 5 minutes old and not in the future, and the message has not expired;
- the nonce is unused (`kv_store` can hold used ones);
- the Ed25519 signature is valid and the public key is not a small-order point. `verifySIWxSignature` does this.

Map the wallet to `wallet:<address>`. Do not map it to another customer merely because `customer_wallets` lists the address; the merchant should opt in to that.

**A client quirk that shapes the design.** From code: when a 402 offers both, the [pay CLI](https://github.com/solana-foundation/pay) picks MPP `charge` before SIWX, so an agent with credit would pay again. If sign-in then returns another 402, plain `pay curl` stops with an error instead of paying. `@x402/fetch` signs in first and pays only if still refused. So keep buying and spending on separate URLs, and do not offer MPP `charge` and SIWX in the same 402.

**Ledger.** No change to balances: `check`, `track`, reservations and `/v1/track/tokens` work as they are. Add a `spend_keys` table. Forward `sign-in-with-x` in both header lists (`PAYMENT_HEADERS` and the SDK's `paywall`), and add a `publicUrl` option to `paywall`.

**New transaction:** none. **New trusted key:** a bearer secret per buyer. A leak costs at most that balance, or less with idea 3. **Effort:** M. Ship flow A first.
**Risk:** key leaks; a wrong public origin behind a proxy; signatures that do not cover the request body or price.

### 3. Budgets on keys, and child keys

**User problem.** "Give this agent $5 a day, only for the cheap model, until Friday." Or a main agent shares one balance among helpers, each with a cap.

**Flow.** The owner, or a key allowed to do so, calls `POST /v1/keys`:

```json
{
  "customerId": "wallet:<address>",
  "name": "research helper",
  "features": ["ai_credits"],
  "maxPerRequest": "50",
  "budget": { "amount": "500", "window": "day" },
  "expiresAt": "2026-12-31T00:00:00Z",
  "allowOverage": false
}
```

There is no standard for this; the fields follow the controls most wallets share. A refusal should name the limit and when it resets:

```json
{ "error": { "code": "budget_exceeded", "limit": "500", "spent": "480", "requested": "50", "resetsAt": "2026-12-26T00:00:00Z" } }
```

Use `403`, not `402`. Paying again would not help, and agents pay automatically on `402`.

**Ledger.** Budgets are in feature units, like balances. Check and add up spending inside the customer transaction that already locks the customer, so parallel calls cannot pass a limit together. Count open reservations. A child key's usage counts against its parent. Store the key id on each usage event, which also gives the merchant spending per agent.

**New transaction:** none. **New trusted key:** none beyond idea 2. **Effort:** M.
**Risk:** the SDK serves known customers when nummo is unreachable. Requests made with a spend key must be refused instead, or the budget is not real.

### 4. Generate the discovery files

**User problem.** An agent cannot buy what it cannot find, and writing this metadata by hand is slow and goes out of date.

**Flow.** `nummo agents export` reads the pricing config and the mounted routes and writes `openapi.json`, `llms.txt` and a pay.sh `PAY.md`. `nummo agents check <url>` requests each paid route and compares the live 402 with the files.

**Format.** In `/openapi.json` (OpenAPI 3.x, HTTPS, `application/json`):

```json
{
  "openapi": "3.1.0",
  "info": { "title": "Example AI", "version": "1.0.0" },
  "x-service-info": {
    "categories": ["ai"],
    "docs": { "homepage": "https://example.com", "llms": "https://example.com/llms.txt" }
  },
  "paths": { "/credits": { "post": {
    "x-payment-info": { "offers": [{
      "intent": "charge",
      "method": "solana",
      "amount": null,
      "currency": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "description": "You choose the amount, from 5 to 500 USDC"
    }] },
    "responses": { "200": { "description": "Credited" }, "402": { "description": "Payment Required" } }
  } } }
}
```

- `amount` is a string in base units, or `null` when the price depends on the request.
- Every paid operation must declare a `402` response.
- Offers allow no other fields. pay-kit's own `openapi()` adds some (`network`, `payTo`, `scheme`, `feePayer`), so its output fails the draft's strict schema. Write our own.
- `PAY.md` front matter: `name`, `title`, `description` (64 to 255 characters), `use_case` (32 to 255), `category` (for example `ai_ml`), `service_url`, `version`, and `openapi: { path: openapi.json }`.

**Ledger:** unaffected. **New transaction or key:** none. **Effort:** S.
**Risk:** low. The MPP discovery format is a draft. A listing is a pull request someone else reviews, and does not guarantee traffic.

### 5. Paid MCP tools on the same balance

**User problem.** A merchant's MCP server should charge for tools, and a customer's existing plan or credits should count.

**Flow.** `nummo.paidTool(server, { name, featureId, value }, handler)`. If the caller has a spend key, draw on the balance. Otherwise return the x402 tool result, or MPP's `-32042` for clients that declare MPP support, and run the tool after payment. On HTTP transports the spend key goes in `Authorization`.

**Format.** The keys in the [MCP table](#paid-mcp-tools), with `mcp://tool/<name>` as the x402 resource URL. `@x402/mcp` and `mppx` have reference code.

**Ledger.** The same `/v1/pay` call, with the tool name in `properties`. **New transaction:** only without a balance. **New trusted key:** none. **Effort:** M.
**Risk:** many MCP clients cannot pay yet, so prepaid keys will probably be the main path.

### 6. Refill under a budget

**User problem.** A long task should not stop when credits run out, and must not drain the wallet either.

**Flow.** A small client wrapper: `withNummoCredits(fetch, { wallet, pack: "10.00", refillBelow: "1.00", maxPerDay: "30.00" })`. When the balance header falls below the threshold, or a 402 points to `/credits`, it buys a pack and retries. Allow one refill at a time, and refuse any origin or `payTo` not already approved.

**Format.** Ideas 1 and 2, nothing new. pay-kit's client caps each payment but not the total, so the wrapper must keep the daily total in durable storage.

Where a person owns the account, the existing on-chain subscription with `autoTopUp` is better, because the agent then holds no money at all. Document that as the first choice.

**Ledger:** unaffected. **New transaction:** one per refill. **New trusted key:** none for us. **Effort:** S. **Risk:** a client-side limit protects against accidents, not a compromised agent. Pair it with a wallet that enforces limits.

### 7. Metered single calls (`upto`), later

**User problem.** Charge the exact token cost of one call from a stranger, with no prepayment.

**Flow and format.** x402 `upto`: the payer escrows a maximum, we serve the call and measure it, then the server signs a voucher for the real amount and settles, refunding the rest. pay-kit 0.13 supports this as a `usage` gate. `/v1/pay` would need two steps, authorise before the handler and settle after it, with a worker for calls that never finish.

**Ledger.** An open reservation, then a paid invoice for the metered amount. **New transactions:** two. **New trusted key:** the puller would also sign vouchers, so it could claim up to each escrowed maximum, though only for the merchant. **Effort:** L.
**Risk:** slower than `exact`, locks the payer's money, and adds stuck-channel cases. Credits with reservations already give exact metering.

### 8. Payment channels, only on request

**User problem.** A buyer wants very cheap streaming payments without trusting the merchant with prepaid credit.

**Flow and format.** MPP `session` or x402 `batch-settlement`: open a channel once, sign a cumulative voucher per request (50 bytes: `0x56 0x01`, channel id, amount, expiry), claim later.

**Ledger.** A new channel table plus grants that follow the highest voucher. **New transactions:** open, claim, close. **Effort:** L.

**Trusted key and risk**

- From code: pay-kit keeps session state in memory with no option to change it, so a restart loses the vouchers that prove what is owed.
- The program needs the payee's signature to close a channel cooperatively. A design that sends money straight to the merchant would need the merchant's key online, or the puller as payee with a 100% split to the merchant.
- The real gain over credits is that the buyer can recover unspent money without asking the merchant. Speed is about the same.

## Not worth it

| Idea | Why not |
|---|---|
| Running a public facilitator | Coinbase charges $0.001 per transaction and screens for sanctions. We would take on fees and compliance for little return |
| Our own marketplace or registry | pay.sh, Agentic Market and x402scan exist. Publish to them |
| Our own agent wallet | Coinbase, Privy, Crossmint and others do it with on-chain or server limits. It would also end "nummo never holds funds" if done custodially |
| Cards through AP2, Visa or Mastercard | Built for shopping with cardholders. Stripe's card minimum for agents is $0.50. Revisit if a merchant asks for card top-ups |
| Skyfire-style agent identity | A wallet address or spend key is enough to bill someone |
| Our own on-chain credits or a credit token | Adds a program and an audit, and makes each call a transaction again |
| pay-kit's MPP `subscription` gate | Duplicates our subscription flow with a second set of records |
| Offering every scheme in every 402 | Clients choose differently, and some choose badly (see idea 2). Fewer options is safer |

## Suggested order

1. The three fee caps from step 0. A few lines, and worth doing before any mainnet use.
2. Ideas 1 and 2A together: buy a pack, get a key, call the API. This is the demo: an agent with USDC goes from nothing to a working AI key in two requests.
3. Budgets (3) and discovery (4), then a pay.sh listing.
4. Wallet sign-in (2B), MCP tools (5) and the refill client (6).
5. Ideas 7 and 8 only when a merchant asks.

## Open questions

- **Refunds.** Is unspent credit refundable? Suggested default: no automatic refund; the merchant can sign one, as with other nummo refunds.
- **Expiry.** Top-up grants never expire today. Some places regulate prepaid balances, so get advice before adding expiry.
- **Minimum pack.** Venice and OpenRouter use $5. On Solana we could go lower; the existing `topUps.min` already controls it.
- **Fee caps.** Which wallets ask for more than 10,000 microlamports when paying over x402? Test Phantom, Privy and Crossmint before enforcing.
