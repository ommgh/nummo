# 06. Readiness

Checked on 2026-12-25. Not covered: moving money on a real chain. The new work below ran only against `FakeChain`, an in-memory chain that follows the Subscriptions program's rules.

**Verdict: ready for a devnet pilot, not for mainnet with other people's money.** The code is in good shape. What is missing is a security review, a run on a real chain, and somewhere for it to live.

## What blocks mainnet

| # | Item | Who |
| --- | --- | --- |
| 1 | A security review of the API, sign-in, spend keys, `/mcp` and `/agent/provision`. None has been done. | Someone independent |
| 2 | The devnet scenarios again (`pnpm e2e:devnet`), extended to what is new: autopay charges, trials, discounts, buying credits over x402 and MPP, subscribing again with the same wallet, and cancel and expiry. | Owner |
| 3 | A small mainnet run with real USDC, signed in a real wallet extension. | Owner |
| 4 | A host, a domain, an email sender, a paid RPC endpoint and a funded puller. Nothing is hosted today. See [guide/deploy.md](guide/deploy.md). | Owner |
| 5 | The placeholders in the Terms and the Privacy Policy (`apps/web/src/site/legal.tsx`): operator, contact, governing law, dates, providers, retention. | Owner, with a lawyer |
| 6 | New npm releases. The published 0.1.0 has none of this, and `/skill.md` and `/auth.md` tell agents to run `npx nummo@latest init --agent`. | Owner |

## What was checked and fixed

| Area | Result |
| --- | --- |
| Money paths | An audit found one critical and five high problems, and several smaller ones. The critical and high ones are fixed, each with a regression test that fails without the fix. One minor item is left: grants that are used up are still read. |
| Operations | Docker images, compose, migrations under a lock, graceful shutdown, request logs with ids, input validation, page cursors, and deleting a customer's personal data. |
| Outages | The SDK queues usage and retries it with the same key and time. The worker finishes agent payments the API was cut off from recording. |
| CI | Typecheck, unit and database tests, and builds, in `.github/workflows/ci.yml`. |

## Known limits

- A wallet whose subscription ended for non-payment must cancel the on-chain record before it can subscribe to the same plan again.
- The on-chain record of a cancelled trial stays open until its period ends. Nothing is pulled from it, but the same wallet cannot subscribe to that plan before then.
- If the retries of an autopay charge run out, the autopay ends and the customer signs again.
- `trackBatch` needs an idempotency key on each event to be safe to retry.
- Webhook endpoints saved with `http://` before that was refused still receive events.
- Sandboxes made by `/agent/provision` and never claimed do not expire.
- There are no refunds, customer emails, seats or embedded checkout.
