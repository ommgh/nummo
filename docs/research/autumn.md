# Autumn: what nummo is modelled on, and where it differs

Read on 2026-12-25 from [useautumn.com](https://useautumn.com), its [pricing](https://useautumn.com/pricing), [changelog](https://useautumn.com/changelog) and [docs](https://docs.useautumn.com/welcome). Nothing was tested with an account.

## In short

Autumn is billing and entitlements on top of the merchant's own Stripe account: `attach`, `check` and `track`, credits, plan versions, a dashboard, a CLI and an MCP server. Named customers include Resend, Mintlify, Mobbin, Firecrawl, Mastra, T3 Chat and Browser Use. Free up to 25,000 USD of billing a month, then 375 USD a month ([pricing](https://useautumn.com/pricing)).

nummo already has the same core. Autumn is far ahead on everything around it, and we should not chase that. The pages we read describe Stripe, RevenueCat and Vercel Marketplace as payment sources and no wallet payments, so what nummo can own is the part Stripe does not do: a spending cap enforced on-chain, direct USDC settlement, and agents that buy credits with a wallet.

## Feature by feature

| Autumn | nummo | Verdict |
| --- | --- | --- |
| `check`, `track`, `attach`, reservations, credit systems, per-feature balances | Yes | Level |
| Pricing as code, versions, previews | Yes | Level |
| Automatic top-ups | Yes, inside the signed ceiling | Level |
| [Spend limits and usage alerts](https://docs.useautumn.com/documentation/modelling-pricing/spend-limits) | The ceiling is on-chain; budgets per key are new | Stronger on caps. Custom alert thresholds are missing |
| [Rewards: discounts, free products, referrals](https://docs.useautumn.com/documentation/modelling-pricing/rewards) | Discount codes are new. No referrals | Partly |
| [Trials](https://docs.useautumn.com/documentation/modelling-pricing/trials) | New | Level for the simple case |
| [Sandbox with no sign-up](https://useautumn.com/auth.md), claimed later by a person | New: `POST /agent/provision` | Copied, because it is how coding agents adopt a tool |
| [MCP server](https://docs.useautumn.com/documentation/mcp), `llms.txt`, OpenAPI | New | Level |
| Entities, seats, pooled team balances | No | The biggest functional gap for team products. Build when a merchant asks |
| Plan migrations, contracts, custom invoices, approval rules, roles per action | No | Sales-led features. Skip |
| Edge cache for checks | No: every check is a Postgres transaction, about 13 ms locally | Needed only at volume |
| Request log search, SQL analytics, warehouse export | No | Later |
| Stripe, RevenueCat, Vercel Marketplace | No | Different product |
| No on-chain cap or agent payments found in the pages read | Yes | The reason to choose nummo |

## What we took from it

1. No sign-up for agents: a test organization and key in one call, claimed later by a person.
2. Pages written for a coding agent: `/auth.md`, `/skill.md`, `/llms.txt`.
3. Discounts and trials, which its merchants expect as basics.

## What it says about the market

Autumn's customers are the AI startups nummo describes as its second audience, and they charge cards through Stripe. A crypto-only tool will not replace that. It can sit beside it, collecting from customers who prefer USDC while the merchant keeps its existing billing, which is what the autopay charges are for.
