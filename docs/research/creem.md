# Creem: feature inventory

Read on 2026-12-25: all of docs.creem.io (from its `llms-full.txt`), the Creem home, pricing, about, comparison and marketplace pages, and five blog posts. Every Creem statement below comes from one of those pages. **Claim only** means a marketing page says it and I found no docs for it. The nummo column comes from [04-api-and-config.md](../04-api-and-config.md), [01-product.md](../01-product.md), `packages/db/src/schema.ts`, the README and a search of the repo. The "worth copying" column is my judgement.

I did not create a Creem account, so nothing here was tested. `creem.io/changelog` does not exist; the [2.0 post][b-20] is the closest thing.

## 1. What Creem is

Creem calls itself "the money platform for the AI era" ([home][home]). It is a merchant of record for software and digital products: Creem is the legal seller, takes card payments, handles tax, invoices and chargebacks, and pays the merchant out. It targets indie hackers, AI builders and small SaaS teams ([fees post][b-fees]). It is based in Tallinn, has 21 people and has raised EUR 7M ([about][about]), including a EUR 5M seed announced with version 2.0 ([2.0 post][b-20]).

### Pricing

| Item | Price | Source |
| --- | --- | --- |
| Every successful payment | 3.9% + $0.40. No monthly or setup fee, no surcharge for international cards | [pricing][pricing] |
| Revenue splits, affiliates | +2% each, on the transactions that use them | [payouts][payouts] |
| Abandoned-cart recovery | +5% of the recovered amount | [payouts][payouts] |
| Bank payout | 7 USD/EUR or 1%, whichever is higher | [payouts][payouts] |
| USDC payout, on Polygon only | 2% of the amount | [payouts][payouts] |
| Chargeback | 25 USD/EUR each | [payouts][payouts] |
| Moderation API | $0.0003 per 1,000 characters | [moderation][moderation] |
| Partner plan | Custom: lower fees, 0% on splits and affiliates, payouts on demand, account manager, Visa card. **Claim only** | [pricing][pricing] |

Payouts run on the 1st and 15th, need a balance of at least 50 USD/EUR, and come after a hold of 7 to 12 days. Processing fees are not returned on refunds ([payouts][payouts]).

### Where Creem's pages disagree

- **Seller countries:** 143 in the [docs][countries], 87 in a [blog post][b-monetize].
- **Tax coverage:** "190+ countries" on the [home page][home], "130+" on the [Stripe comparison][cmp-stripe], "50+" for remittance on the [pricing page][pricing].
- **iPhone app:** "live on the App Store" in the [2.0 post][b-20], TestFlight beta only in the [docs][mobile].
- **Postpaid usage billing:** shipped according to the [2.0 post][b-20], "off by default" and switched on by support according to the [migration docs][mig-polar].
- **Moving subscribers to a new price:** "no built-in flow" in [one doc][sub-managing]; the [API reference][search-subs] says to send `items[].price_id` for each subscription.

## 2. Features

"Have it?" is about nummo today.

### Usage billing and credits

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Usage events | `POST /v1/events/ingest`, 100 per batch, idempotent on `event_id` | [usage][usage] | Yes, 1,000 per batch | No, already ahead |
| Meters | Match events by name, filter on properties, then count, sum, average, min, max or unique | [usage][usage] | Partly: we sum a value per feature | Yes, later: `unique` and `max` allow pricing by active users or peak use |
| Meter and event preview | Test a meter or an event without saving it | [usage][usage] | No | Yes: small, and catches setup mistakes early |
| Event warnings | The ingest response says when no meter matched or the event is too late to count | [usage][usage] | No | Yes: small, prevents silent lost revenue |
| Usage prices | Price per unit (fractions allowed), free allowance, cap | [usage][usage] | Yes: included amount, overage, overage cap | No, have it |
| Prepaid usage | Usage draws down a credit wallet automatically, by calendar month in UTC | [usage][usage] | Yes, in the same call as `track` | No, ours is immediate |
| Postpaid usage | Billed at renewal. Off until support enables it | [migration][mig-polar] | Yes, as overage | No, have it |
| Credit accounts | Several named wallets per customer, on a double-entry ledger | [credits][credits], [accounts][cr-accounts] | Yes: credit systems, grants, ledger | No, have it |
| Reverse a transaction | Undo one debit exactly, for example when a generation fails | [transactions][cr-tx] | Partly: a reservation can be released, a finished `track` cannot be reversed by id | **Yes: AI jobs fail after charging** |
| Freeze and close an account | Stop spending without losing the balance | [accounts][cr-accounts] | No | Yes: small, useful for abuse |
| Balance at a past time | `?at=` on the balance endpoint | [accounts][cr-accounts] | No | Yes: helps support and disputes, the ledger already holds the data |
| Move credits between accounts | One balanced entry touching several accounts | [transactions][cr-tx] | No | Not now: matters only once teams share credits |
| Credits with a product | Granted on purchase or on each renewal; unused ones expire or carry over | [Gen AI guide][genai-tech] | Partly: granted, reset each period, no rollover (docs/01 says "Later") | Yes: rollover is a common pricing choice |
| Automatic top-up | Recharges the saved card below a threshold. Support must enable card-on-file first | [auto-refill][autorefill], [card on file][cof] | Yes, inside the ceiling the wallet signed | No, ours is safer and needs no support ticket |
| Auto-refill limits | Refills per day, cooldown, monthly cap, set per customer | [auto-refill][autorefill] | Partly: a cap per period set by the plan | Yes: let the customer lower the cap or switch it off in the portal |
| Credits-ran-out email | Emails the customer once per episode and sends a webhook | [usage][usage] | Partly: `balance.depleted` webhook, no email | **Yes: this is where a top-up sale happens** |
| Credit webhooks | `credits.granted`, `credits.consumed`, `credits.auto_recharged`, `customer_credits.exhausted` | [API intro][api-intro] | Partly: `balance.low`, `balance.depleted` | Yes for granted; consumed would be noisy |

### Subscriptions and pricing

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Billing periods | Daily, monthly, 3 and 6 months, yearly, custom | [subscriptions][subs] | Partly: days or hours, no calendar months | No: the on-chain plan uses a fixed period |
| Trials | Free or paid; ending one early must be enabled by support | [trials][trials] | No | **Yes: the most basic gap we have** |
| Discount codes | Percent or fixed; once, for N months or forever; expiry, use limit, per product | [discounts][discounts] | No | **Yes: every launch needs them. Forever discounts may need their own on-chain plan** |
| Seats | A quantity times the price. Creem does not count seats used | [seats][seats] | No (docs/01 says "Later") | Yes, after trials and discounts |
| Upgrade, downgrade | Proration charged now or not at all; a downgrade refunds unused time | [managing][sub-managing] | Yes | No, have it |
| Pause and resume | Stops billing while keeping the subscription, by API | [pause API][pause] | No | Yes: the worker would skip renewals while paused |
| Cancel now or at period end | Also undo a scheduled cancel | [cancel and refund][sub-refunds] | Yes, by wallet | No, have it |
| Price versions | A price change makes a new version; list how many subscribers sit on each | [product prices][prices] | Partly: versioned plans; I did not find a subscriber count per version | Yes: a count per version is cheap |
| Product groups | Products a customer can switch between, with upsells at checkout | [bundles][bundles] | Partly: the portal offers plan changes | No, plans already work this way |
| Pay what you want | Buyer picks the price, one-time only | [pay what you want][pwyw] | No | No: wrong use case |
| Refunds | Full or partial in the dashboard, full only by API | [cancel and refund][sub-refunds], [refund API][refund] | No, described in docs/03 as a transfer the merchant signs | **Yes: prepare the transfer, record it on the invoice, send a webhook** |
| Failed payments | Automatic retries, email to the customer, grace period | [cancel and refund][sub-refunds] | Partly: retries and grace, no customer email | Yes: the email is the missing half |

### Checkout and portal

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Checkout API | Hosted page; metadata, request id, prefilled email, custom price | [checkout API][checkout] | Yes, for plans and top-ups | Partly: add metadata passed through to webhooks |
| Payment links | A shareable link per product, no code | [links][links] | No: a checkout belongs to a known customer | Yes, later: "pay with a wallet, no code" is an easy demo |
| Embedded checkout | Popup or inline, with React, Vue and Svelte packages | [embed][embed] | No | **Yes: keeps buyers in the app, and wallets already work in the page** |
| Branding | Logo, colours and theme on checkout and receipts | [branding][branding] | No setting found | Yes: small |
| Custom fields | Extra questions at checkout | [fields][fields] | No | No: the app already knows its user |
| Languages | 42 | [languages][languages] | No | No, not yet |
| Custom domain | Checkout and storefront on the merchant's own domain | [domains][domains] | Partly: self-hosting gives this | Later, for the hosted version |
| Payment methods | Cards, Apple Pay, Google Pay, Alipay, iDEAL. PayPal "coming soon" | [methods][methods] | No, USDC only | No: needs a processor |
| Customer portal | Cancel, resume, change plan, replace card, invoices, files, licence keys. Customers sign in by email or Google | [portal][portal] | Yes, plus usage, ceiling and on-chain receipts. Opened only from the app | Yes: a sign-in page, by wallet signature |
| Abandoned-cart email | One email 24 hours after an unfinished checkout | [abandoned cart][cart] | No | No: we often have no email |

### AI agents and developer tools

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Agent sandbox | One call with no key or signup returns a test store, an API key and a claim token | [sandbox][sandbox] | No | **Yes, first. Devnet makes it cheap** |
| Hosted MCP server | 80+ actions after an OAuth sign-in | [MCP][mcp] | No | **Yes** |
| Skill file, llms.txt | `SKILL.md`, `HEARTBEAT.md` for monitoring, `llms-full.txt`, `.md` on any docs page, Claude Code plugin | [skill files][skills], [AI SDKs][ai-sdks] | No | **Yes: little work, helps every coding agent** |
| Agentic Marketplace | Agents search and buy products from sellers | [marketplace docs][mkt-docs] | No | Not the shop. Copy the spending caps and key delivery (section 3) |
| CLI | Every resource, interactive mode, JSON output, dry run | [CLI][cli] | Partly: 11 commands | Yes: `--json` everywhere |
| Local webhook forwarding | `creem listen` sends events to localhost with no tunnel | [CLI][cli] | No | **Yes: removes the worst step of local setup** |
| Catalog file | Products in JSON, YAML or TypeScript; check, then apply | [catalog file][catalog] | Yes: `nummo.config.ts` and `push` | No, have it. An editor schema is not needed in TypeScript |
| Catalog check on pull requests | GitHub Action that comments what a price change will do | [catalog PRs][catalog-pr] | No | Yes: small, needs a dry run of `push` |
| Promote test to live | Copies the catalog, matched by key, with a preview | [promote][promote] | Partly: push the same file with a live key | No, have the equivalent |
| Import from another platform | Stripe, Paddle, Polar, Lemon Squeezy, Gumroad, Dodo. Catalog only, not customers | [migrate][migrate] | No | Yes, later: Stripe or Polar into `nummo.config.ts` |
| Webhooks | Several endpoints, event filters, resend, test event; 5 attempts in 24 hours | [webhooks][webhooks] | Partly: one endpoint, 12 attempts, no filter, resend or test | **Yes: resend, test event and filters** |
| Endpoint-down email | Warns the merchant when deliveries fail. **Claim only** | [2.0 post][b-20] | No | Yes: small |
| Scoped API keys | Keys limited by resource and action | [CLI promote][promote] | No: a key has full access | Yes: needed before MCP |
| SDKs | TypeScript, Next.js, Better Auth, Convex; community ones for Nuxt and others | [TypeScript][ts], [community][community] | Partly: TypeScript, Hono and fetch | Yes: a Better Auth plugin, since we use it ourselves |
| Access check | Better Auth and Convex packages answer "does this user have an active plan" from local records. Limits are compared with counters the app keeps | [Better Auth][ba-client], [Convex][convex-ent] | Yes, stronger: `check` answers from live balances | No, we are ahead |

### Selling and growth

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Revenue splits | Up to 10 recipients, per product or whole store, refund clawback | [splits][splits] | No | Maybe: a natural fit for on-chain money, but check first that the Subscriptions program allows it in one payment |
| Affiliate programme | Join page, approval, rates per product and partner, two tiers, 180-day cookie, payouts | [affiliates][affiliates] | No | Not now: large, and separate tools exist |
| Short links | QR codes, passwords, expiry, country and device redirects, revenue per link | [short links][short] | No | No: a link shortener is not billing |
| Storefront | Hosted product page | [storefronts][store] | No | No: our merchants have an app |
| Storefront funnel | Views, clicks, orders. **Claim only** | [2.0 post][b-20] | No | No |
| Licence keys | Activation limits, expiry, check from the client without a secret key | [licences][licenses] | No | Maybe: as API keys handed to a paying agent |
| File downloads | Files delivered after purchase | [files][files] | No | No: not usage billing |
| GitHub repo access | Adds the buyer to a private repo, removes them on refund | [GitHub][github] | No | No |
| Private note | Text shown after purchase | [notes][notes] | No | No |
| Merchant referrals | Reward for bringing other merchants | [referral][referral] | No | No |
| Regional pricing | Through Evendeals | [Evendeals][evendeals] | No | No |
| Other integrations | Framer, Strapi, Sequenzy email, five affiliate tools | [Framer][framer], [Strapi][strapi], [Sequenzy][sequenzy] | No | No: webhooks cover it for now |

### Running the business

| Feature | What it does | Source | Have it? | Worth copying? |
| --- | --- | --- | --- | --- |
| Tax and invoices | Collects and remits VAT, GST and sales tax | [merchant of record][mor] | No, on purpose | No: needs a merchant of record |
| Fraud and chargebacks | Creem handles disputes, $25 each | [payouts][payouts] | Does not apply: USDC transfers have no chargeback | No |
| Payouts | Bank or USDC on Polygon | [payouts][payouts] | Not needed: money lands in the merchant's wallet | No |
| Prompt moderation | `allow`, `flag` or `deny`. Required for AI image and video sellers | [moderation][moderation] | No | No: it protects Creem's card account |
| Account review | Each store is reviewed before it can take live payments, 1 to 3 working days | [reviews][reviews] | None | No: having none is a selling point |
| Stats API | Revenue, recurring revenue and counts over time | [stats][stats] | Partly: dashboard only | Yes: expose the dashboard figures |
| AI business assistant | Answers questions about revenue. **Claim only** | [Stripe comparison][cmp-stripe] | No | No: MCP covers it |
| Mobile app | Sales alerts, transactions, customers | [mobile][mobile] | No | No: a Telegram or Slack alert does the job |
| Team members | Invite people to a store | [dashboard][dash] | Yes | No, have it |

## 3. AI agents and AI credits

Creem has three separate agent products: tools for an agent that **sets up** billing, tools for an agent that **runs** the store, and a marketplace where an agent **buys**.

### Setting up: the agent sandbox

`POST https://test-api.creem.io/v1/sandboxes` with no key, email or signup returns a store id, a `creem_test_` key, a claim token and an expiry date 7 days away ([sandbox][sandbox]). The agent builds products, checkouts and webhooks. The human then opens `creem.io/claim`, signs in and pastes the token; the sandbox becomes their store and the test key keeps working. Unclaimed sandboxes stop working after 7 days and send no emails to buyers.

The home page pairs this with one line to paste into an agent: "Read https://creem.io/SKILL.md and help me get started with Creem".

### Running the store: MCP, CLI and skill files

The hosted server at `https://mcp.creem.io/mcp` works with Claude, ChatGPT, Codex, Cursor and others ([MCP][mcp]).

- The merchant signs in with OAuth. There is no key to copy.
- It has more than 80 actions, grouped so that the merchant can grant each group separately: products, checkouts, discounts, customers, subscriptions, refunds, credits, meters, webhooks.
- `?readonly=true` blocks every change.
- Limits are 120 requests and 30 changes a minute, and at most 3 high-impact changes per request.
- A person must confirm two things only: switching to live mode and submitting business details. **Refunds, cancellations and deletions run without a confirmation from Creem**, and the docs warn that an agent may act on text written by buyers.
- Affiliates and splits are read-only.

`HEARTBEAT.md` is a routine an agent repeats to report new sales, failed payments and cancellations ([monitoring][monitoring]).

### Buying: the Agentic Marketplace

An agent searches listings with no key or account, over HTTP or MCP. Creem approves every listing, and sellers join by invitation ([docs][mkt-docs], [page][mkt]). On 2026-12-25 the [full list][mkt-index] held 473 listings from 94 sellers, one of whom had 110. By type: 131 templates, 119 UI kits, 116 SDKs and tools, 73 datasets, 24 APIs and 10 credit packs.

**First purchase.** The agent makes a checkout link, the human pays by card, and the agent collects the goods with a claim token.

**Later purchases** ([buyer guide][mkt-skill]). On that first checkout the human can tick a box that saves the card and sets three limits: per purchase, per day and per month. The agent gets a `creem_agent_` key and buys by itself.

- Each buy needs an idempotency key and must say whether the owner asked for it or the agent decided.
- A refusal has a code, such as `over_daily_cap`.
- In approve-each mode the owner gets an email and has 24 hours to accept.
- The owner is emailed after each purchase, and is liable for everything the agent buys ([terms][agent-terms]).
- Only one-time products can be bought this way. The seller docs still mark agent-pays as "rolling out".

**Delivery of API keys** ([docs][mkt-docs]). Creem sends the seller a `marketplace.grant.requested` webhook. The seller answers with a new key within 24 hours or the buyer is refunded. The agent can read the key for 15 minutes. The next purchase from the same seller tops up the same account. The listing also tells the agent which call checks the key, which reads the balance and which refills it. Creem tests all this before the listing goes live.

This is card commerce with a permission layer. It does not price single requests: I found no x402, MPP, Solana or other on-chain payment in the docs.

### AI credits

The recommended flow for an AI app is ([guide][genai-tech]):

1. Create a wallet for each user.
2. Sell credit packs or plans; Creem adds the credits on payment and on renewal.
3. Read the balance before generating.
4. Screen the prompt with the moderation API.
5. Debit the wallet with the moderation id. Creem refuses a debit without one from this kind of wallet.
6. Generate, and reverse the debit if the model fails.

An app can instead send usage events and let a prepaid usage price debit the wallet ([usage][usage]). Things to know:

- **Nothing blocks at zero.** The customer gets an email, the app gets a webhook, and the app decides whether to stop. A direct debit does fail when the balance is too low.
- **There are no reservations** for a call whose cost is unknown; the choices are to debit and reverse, or to debit afterwards.
- **There is no price table per model.** The merchant converts tokens to credits.
- **Usage can go uncollected.** A top-up alone does not trigger collection; the next event in the same month does. If none arrives, the shortfall stays unpaid.
- **Automatic top-ups need support.** The merchant must ask for card-on-file, and customers cannot yet opt in from the portal ([auto-refill][autorefill]). Creem never retries a declined charge, and pauses a card after 5 declines in 24 hours ([card on file][cof]).

### What to take from this

Creem's setup flow is ahead of ours, and its purchase controls are good. Its payment rail for agents is a stored card with a human at the start. nummo has the better rail and lacks the controls, so the useful combination is an owner who signs an on-chain limit, sets smaller daily and per-purchase caps, chooses approve-each if wanted, and gets a message after each payment.

## 4. What nummo can do that Creem cannot

nummo has only run on devnet so far (README), so these are built rather than proven in production.

| nummo | Creem |
| --- | --- |
| Customers pay in USDC on Solana | No on-chain checkout: "Stablecoin payouts yes. On-chain checkout no." ([fees post][b-fees]) |
| An agent pays for one request over x402 or MPP, with no account, card or human | Nothing found. The first purchase needs a human with a card |
| Money goes straight to the merchant's wallet | Creem holds it for 7 to 12 days, then charges to pay it out |
| The chain enforces the most a customer can be charged per period, and the customer signs for it once | Limits live in Creem's own system |
| `check` and `track` in one call, with on/off features and live balances | No such endpoint. The app compares limits itself |
| Reservations for calls whose cost is unknown | No |
| Tokens priced per model with `trackTokens` | No |
| Overage and top-ups that work without asking support | Postpaid usage and saved-card top-ups must be enabled |
| Open source (Apache-2.0), can be self-hosted | Hosted only, as far as I read |
| `nummo verify` checks our records against the chain | Does not apply |
| No account review, no list of banned products in the software | Review before live payments, with a long [list of banned products][reviews] that includes trading bots and "NFT & crypto asset products" |

In return, Creem has cards, tax handling, invoices and disputes, which nummo leaves to the merchant.

[home]: https://www.creem.io/
[pricing]: https://www.creem.io/pricing
[about]: https://www.creem.io/about
[cmp-stripe]: https://www.creem.io/comparisons/stripe
[b-20]: https://www.creem.io/blog/introducing-creem-2-0
[b-fees]: https://www.creem.io/blog/honest-payment-fee-breakdown-creem-vs-stripe-paddle-ls
[b-monetize]: https://www.creem.io/blog/how-to-monetize-ai-agents
[mkt]: https://www.creem.io/marketplace
[mkt-index]: https://creem.io/marketplace/index.md
[mkt-skill]: https://creem.io/marketplace/SKILL.md
[agent-terms]: https://www.creem.io/agentic-payment-terms
[payouts]: https://docs.creem.io/merchant-of-record/finance/payouts
[methods]: https://docs.creem.io/merchant-of-record/finance/payment-methods
[countries]: https://docs.creem.io/merchant-of-record/supported-countries
[mor]: https://docs.creem.io/merchant-of-record/what-is
[reviews]: https://docs.creem.io/merchant-of-record/account-reviews/account-reviews
[genai-tech]: https://docs.creem.io/merchant-of-record/account-reviews/gen-ai-technical-integration-guide
[moderation]: https://docs.creem.io/features/moderation
[usage]: https://docs.creem.io/features/usage-based-billing
[credits]: https://docs.creem.io/features/customer-credits/introduction
[cr-accounts]: https://docs.creem.io/features/customer-credits/accounts
[cr-tx]: https://docs.creem.io/features/customer-credits/transactions
[autorefill]: https://docs.creem.io/features/customer-credits/auto-refill
[cof]: https://docs.creem.io/features/card-on-file-charges
[subs]: https://docs.creem.io/features/subscriptions/introduction
[sub-managing]: https://docs.creem.io/features/subscriptions/managing
[sub-refunds]: https://docs.creem.io/features/subscriptions/refunds-and-cancellations
[trials]: https://docs.creem.io/features/trials
[discounts]: https://docs.creem.io/features/discounts
[seats]: https://docs.creem.io/features/seat-based-billing
[bundles]: https://docs.creem.io/features/product-bundles
[pwyw]: https://docs.creem.io/features/pay-what-you-want
[prices]: https://docs.creem.io/api-reference/endpoint/list-product-prices
[search-subs]: https://docs.creem.io/api-reference/endpoint/search-subscriptions
[stats]: https://docs.creem.io/api-reference/endpoint/get-stats-summary
[refund]: https://docs.creem.io/api-reference/endpoint/refund-payment
[pause]: https://docs.creem.io/api-reference/endpoint/pause-subscription
[api-intro]: https://docs.creem.io/api-reference/introduction
[checkout]: https://docs.creem.io/features/checkout/checkout-api
[links]: https://docs.creem.io/features/checkout/checkout-link
[embed]: https://docs.creem.io/features/checkout/embedded-checkout
[branding]: https://docs.creem.io/features/checkout/checkout-customization
[fields]: https://docs.creem.io/features/checkout/checkout-custom-fields
[languages]: https://docs.creem.io/features/checkout/checkout-localization
[domains]: https://docs.creem.io/features/custom-domains
[portal]: https://docs.creem.io/features/customer-portal
[cart]: https://docs.creem.io/features/addons/abandoned-cart-recovery
[licenses]: https://docs.creem.io/features/addons/licenses
[files]: https://docs.creem.io/features/addons/file-downloads
[github]: https://docs.creem.io/features/addons/github-repository-access
[notes]: https://docs.creem.io/features/addons/private-notes
[splits]: https://docs.creem.io/features/split-payments
[affiliates]: https://docs.creem.io/features/affiliate-program
[short]: https://docs.creem.io/features/short-links
[store]: https://docs.creem.io/features/storefronts
[referral]: https://docs.creem.io/features/referral-program
[mkt-docs]: https://docs.creem.io/features/agentic-marketplace
[sandbox]: https://docs.creem.io/ai/for-agents/sandbox
[mcp]: https://docs.creem.io/ai/for-agents/hosted-mcp
[skills]: https://docs.creem.io/ai/for-agents/skill-files
[monitoring]: https://docs.creem.io/ai/for-agents/store-monitoring
[ai-sdks]: https://docs.creem.io/code/sdks/ai-agents
[cli]: https://docs.creem.io/code/cli
[catalog]: https://docs.creem.io/code/cli-catalog-file
[catalog-pr]: https://docs.creem.io/code/cli-catalog-pull-requests
[promote]: https://docs.creem.io/code/cli-promote
[webhooks]: https://docs.creem.io/code/webhooks
[ts]: https://docs.creem.io/code/sdks/typescript
[community]: https://docs.creem.io/code/community/community-resources
[ba-client]: https://docs.creem.io/code/sdks/better-auth/client
[convex-ent]: https://docs.creem.io/code/sdks/convex/entitlements
[migrate]: https://docs.creem.io/getting-started/migrate/overview
[mig-polar]: https://docs.creem.io/getting-started/migrate/polar
[mobile]: https://docs.creem.io/getting-started/mobile-app
[dash]: https://docs.creem.io/getting-started/dashboard-overview
[evendeals]: https://docs.creem.io/integrations/evendeals
[framer]: https://docs.creem.io/integrations/framer
[strapi]: https://docs.creem.io/integrations/strapi
[sequenzy]: https://docs.creem.io/integrations/sequenzy
