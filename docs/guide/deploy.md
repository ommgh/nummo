# Self-hosting and mainnet

nummo is two processes and a Postgres database:

| Process | Command | Does |
| --- | --- | --- |
| API | `node apps/api/src/server.ts` | `/v1` API, hosted checkout, customer portal, the website and merchant dashboard (built from `apps/web`), accounts at `/api/auth`. Applies migrations on start; so does the worker, and a lock lets only one process migrate at a time. |
| Worker | `node apps/worker/src/main.ts` | Renewals, overage and top-up pulls, retries, reconciliation with the chain, webhook delivery. Safe to run two: each job takes a Postgres advisory lock. |

Node runs the TypeScript directly. The one build step is the website and dashboard: `pnpm build:web` writes `apps/web/dist`, which the API serves. The Dockerfile does it for you.

## Docker

One image runs both processes, in production mode. Two settings have no default there, and the processes stop at once and say so when they are missing. Put them in `.env`:

```bash
cp .env.example .env                                            # if you have none yet
echo "NUMMO_PUBLIC_URL=http://localhost:8787" >> .env           # the address people reach the API at
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" >> .env
```

To settle, also set `NUMMO_TEST_PULLER_KEY=./keys/puller.json` ([quickstart, step 2](quickstart.md#2-create-the-puller-wallet)). Then run everything, Postgres included:

```bash
docker compose --profile app up --build
```

`./keys` is mounted into the containers, so the same path works inside and outside Docker. The containers run as user id 1000 and the CLI writes key files only their owner can read: if `id -u` prints something else, put the key's JSON byte array in `NUMMO_TEST_PULLER_KEY` instead of a path.

With a database of your own, run the image twice:

```bash
docker build -t nummo .
docker run --env-file .env -e DATABASE_URL=postgres://... -v ./keys:/app/keys:ro --stop-timeout 30 -p 8787:8787 nummo
docker run --env-file .env -e DATABASE_URL=postgres://... -v ./keys:/app/keys:ro --stop-timeout 40 nummo node apps/worker/src/main.ts
```

Inside a container `localhost` is the container. To reach the Postgres from `pnpm db:up`, add `--add-host host.docker.internal:host-gateway` and use `postgres://nummo:nummo@host.docker.internal:5434/nummo`.

`docker run --env-file` takes everything after the `=` literally, so keep comments in `.env` on their own lines and leave values unquoted.

## On a hosting platform

There is no hosted nummo to sign up for yet: you run your own. Any host that runs a container and Postgres 18 will do. You need three things: the database, and two services built from this repository's Dockerfile.

| Service | Settings |
| --- | --- |
| API | Public HTTPS address, forwarded to `PORT` (8787 by default; some platforms set their own). Health check `/health`. Variables: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `NUMMO_PUBLIC_URL` (the public address), `NUMMO_TEST_PULLER_KEY` (as a JSON byte array, since there is no key file), `NUMMO_TEST_RPC_URL`. |
| Worker | Start command `node apps/worker/src/main.ts`, restart always, no public address. The same variables; it does not need `BETTER_AUTH_SECRET`. |

- **Client address.** The per-IP limits read `X-Real-IP`. Set `NUMMO_CLIENT_IP_HEADER` to the header your proxy sets, or to nothing when there is no proxy.
- **Stopping.** On SIGTERM the API refuses new connections and gives requests in progress 25 seconds (`NUMMO_SHUTDOWN_TIMEOUT`). Let your platform wait longer than that before it kills the process; 30 seconds is a common default.
- **Migrations.** Each process migrates on start, taking turns. They need a direct connection to Postgres, or a pooler in session mode: PgBouncer's transaction mode breaks the lock they use.

Sign up at `/sign-up` on the public address, name the organization and create keys under **API keys**. To give an org made earlier with the bootstrap script an owner, sign up first, then run this where the API runs:

```bash
node apps/api/src/bootstrap.ts --org org_... --owner you@example.com
```

Add `NUMMO_LIVE_*` variables only after the mainnet checklist below.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | local | Postgres connection string. |
| `PORT` | 8787 | API port. |
| `BETTER_AUTH_SECRET` | — | **Required in production** by the API. Signs dashboard sessions; 32+ random bytes (`openssl rand -base64 32`). Changing it signs everyone out. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | — | Offer "Continue with GitHub". Callback URL: `<NUMMO_PUBLIC_URL>/api/auth/callback/github`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | — | Offer "Continue with Google". Callback URL: `<NUMMO_PUBLIC_URL>/api/auth/callback/google`. |
| `NUMMO_TRUSTED_ORIGINS` | — | Extra origins (comma-separated) allowed to call `/api/auth`, for a dashboard served from another domain. |
| `NUMMO_PUBLIC_URL` | `http://localhost:8787` in development | **Required in production**, by the API and the worker. Public base URL: checkout and portal links, and the metadata link written on-chain with each published plan, which cannot be changed later. Use `https://`; the dashboard cookie is then marked Secure. |
| `NUMMO_TEST_PULLER_KEY`, `NUMMO_LIVE_PULLER_KEY` | — | Puller keypair per environment: a file, relative to the repository's root, or a JSON byte array. Without one, that environment's settlement and agent payments are off. The puller also pays the network fee of each x402 and MPP payment (about 0.00001 SOL). |
| `NUMMO_MPP_SECRET` | derived from the puller key | Binds MPP challenges to their contents. Set it explicitly if you rotate the puller key. |
| `NUMMO_MPP_REALM` | `nummo` | The realm in MPP challenges. |
| `NUMMO_TEST_RPC_URL`, `NUMMO_LIVE_RPC_URL` | public cluster | RPC endpoint. Use a provider's on mainnet. |
| `NUMMO_TEST_MINT`, `NUMMO_LIVE_MINT` | USDC | Token mint. Mainnet refuses anything but USDC unless `NUMMO_LIVE_ALLOW_MINT` names it too. |
| `NUMMO_TEST_PRIORITY_FEE`, `NUMMO_LIVE_PRIORITY_FEE` | 0, 10000 | Micro-lamports per compute unit. |
| `NUMMO_SETTLEMENT_THRESHOLD` | 5 | USDC of overage accrued before it is pulled mid-period. |
| `NUMMO_RETRY_SCHEDULE` | `1h,6h,24h,72h` | Retries after a failed pull. Keep the last one shorter than your shortest billing period. |
| `NUMMO_SETTLE_EVERY`, `NUMMO_RECONCILE_EVERY`, `NUMMO_AGENT_RECONCILE_EVERY` | 10s, 2m, 1m | Worker cadences. The last one finishes agent payments the API was cut off from recording. |
| `NUMMO_SETTLE_CONCURRENCY` | 8 | How many customers to settle or reconcile at once, per environment. Lower it if your RPC endpoint limits you. |
| `NUMMO_MASS_MISSING_LIMIT` | 2, or a tenth of the subscriptions checked if that is more | If more on-chain records than this are missing in one pass, the RPC endpoint is assumed to be wrong: no subscription is ended, and an alert goes out. Raise it only when you know they are really gone. |
| `MIGRATE_ON_START` | 1 | Set to 0 if you run `pnpm db:migrate` as its own step. Not needed for several replicas: they take turns. |
| `NUMMO_SHUTDOWN_TIMEOUT` | 25s | How long the API lets requests in progress finish after SIGTERM or SIGINT. |
| `NUMMO_WEBHOOK_ALLOW_PRIVATE` | — | In production a webhook endpoint must be `https` on a public host. `1` also allows `http` and private addresses, for a receiver on your own network. Leave it off if people you do not know have accounts: they choose the URLs your server calls. |
| `NUMMO_PROVISION` | on | `off` stops [coding agents](for-agents.md) making organizations without an account. Claiming one still works. |
| `NUMMO_PROVISION_PER_IP`, `NUMMO_PROVISION_PER_HOUR` | 5, 60 | How many such organizations an hour, from one address and in all. |
| `MAIL_FROM` | — | Sender of account email, e.g. `nummo <no-reply@example.com>`. Needed with either transport below. |
| `RESEND_API_KEY` | — | Send email through Resend's HTTP API. Needs a domain verified in Resend. |
| `SMTP_URL` | — | Or send through any SMTP server: `smtps://user:pass@smtp-relay.brevo.com:465`. Without either, reset emails are printed to the console in development and dropped (with a warning) in production. |
| `NUMMO_RATE_LIMIT_API` | 100 | Requests per second per org and environment on `/v1` (burst twice that). |
| `NUMMO_RATE_LIMIT` | on | `off` turns every API rate limit off. |
| `NUMMO_CLIENT_IP_HEADER` | `x-real-ip` | Header with the client's address, for per-IP limits. Set it empty when the API faces the internet with no proxy in front, or clients can forge it. |
| `NUMMO_ALERT_WEBHOOK_URL` | — | Worker alerts (low puller SOL, a loop failing three times in a row) go to this Discord or Slack webhook, ntfy.sh topic, or JSON endpoint. |
| `NUMMO_ALERT_MIN_SOL` | 0.05 | Alert when a puller holds less SOL than this. |
| `NUMMO_HEARTBEAT_URL` | — | The worker GETs this at most once a minute after a settlement pass: point it at a dead-man's switch (Healthchecks.io) to hear when the worker stops. |

Test keys (`nummo_sk_test_…`) settle on devnet, live keys (`nummo_sk_live_…`) on mainnet, with separate data. The dashboard has a Test/Live switch, and owners and admins create both kinds of key under **API keys**.

Rate limits (per IP unless noted): `/v1` 100 requests a second per org with a burst of 200, and 10 wrong-key attempts a minute; checkout, portal and plan metadata reads 120 a minute; checkout and portal writes 20 a minute; the dashboard API 300 a minute. Better Auth limits sign-in to 3 attempts per 10 seconds and reset requests to 3 a minute. Refusals are `429 rate_limited` with `Retry-After`; the SDK treats them like an outage, so `check` fails open and `track` is queued and resent. The counters live in the API process, so with several API replicas each keeps its own.

## Email

Accounts send one email today: the password reset link (valid one hour, once; it signs out every other session). Pick a provider:

| Provider | Free tier | Needs | Use |
| --- | --- | --- | --- |
| [Brevo](https://www.brevo.com/free-smtp-server/) | 300 emails a day | A verified sender address; no domain needed | Start here if you have no domain: `SMTP_URL=smtp://<login>:<smtp key>@smtp-relay.brevo.com:587` |
| [Resend](https://resend.com/pricing) | 3,000 a month, 100 a day | A domain you can add DNS records to | Best developer experience once you own a domain: `RESEND_API_KEY` |
| Gmail SMTP | about 500 a day | An app password on a Google account with 2-step verification | Fine for testing; mail comes from a gmail.com address |
| Amazon SES | pay per use, about 0.10 USD per 1,000 | A domain and leaving the SES sandbox | Cheapest at volume |

## Monitoring and alerts

Free, layered, nothing to run yourself:

| What can go wrong | What tells you | Set up |
| --- | --- | --- |
| A deploy fails, or a service keeps crashing | Your platform's own notifications | Most can email you or call a webhook when a deploy fails or a service stops |
| The API or its database is down | [UptimeRobot](https://uptimerobot.com/) free plan: 50 monitors every 5 minutes, email alerts | Monitor `https://<api>/health/deep` (checks the database and answers 503 if it is down) |
| The worker died or hangs | [Healthchecks.io](https://healthchecks.io/) free plan (20 checks): alerts when the worker's pings stop | Create a check with a 5-minute period, set `NUMMO_HEARTBEAT_URL` on the worker |
| The puller runs out of SOL, or the RPC or database keeps failing | The worker's own alerts | `NUMMO_ALERT_WEBHOOK_URL` on the worker: a Discord webhook, or `https://ntfy.sh/<a long random topic>` with the ntfy phone app |
| Payments or webhooks misbehave | The dashboard, and `nummo verify` | Run `nummo verify` after anything unusual |
| The nightly backup did not run | Healthchecks.io | A second check, set as `BACKUP_HEARTBEAT_URL` on the backup job |

Error tracking (Sentry's free plan, 5,000 errors a month) is worth adding once real users arrive.

## Backups

Two layers:

1. **Snapshots by your host** of the database or its volume, daily if it offers them, and one by hand before risky changes. They usually live in the same account, so they do not help if that is lost.

2. **A nightly logical dump kept somewhere else**, with `scripts/backup`: `pg_dump`, checked with `pg_restore --list`, optionally encrypted with AES-256, uploaded to any S3-compatible bucket, dumps older than 30 days pruned. [Cloudflare R2](https://developers.cloudflare.com/r2/pricing/) (10 GB free, no egress fees) or Backblaze B2 (10 GB free) cost nothing at this size. Run it as a scheduled job:

   | Setting | Value |
   | --- | --- |
   | Dockerfile path | `scripts/backup/Dockerfile` (build context `scripts/backup`) |
   | Schedule | `0 21 * * *` (daily, UTC) |
   | Restart policy | Never |
   | Variables | `DATABASE_URL`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_PASSPHRASE` (keep a copy outside the host: without it the dumps cannot be read), `BACKUP_HEARTBEAT_URL` |

   Restore into a new, empty database and check it before pointing anything at it:

   ```bash
   BACKUP_PASSPHRASE=... scripts/backup/restore.sh nummo-2026-11-18T210000Z.dump.enc postgres://.../nummo_restore
   ```

   Rehearse a restore every few months: an untested backup is a guess.

## Logs

In production each line is JSON; in development it is plain text. Every request gets one line, with its time, request id, method, route, status, duration in milliseconds and organization. Successful health checks are left out.

Every response has an `X-Request-Id` header. If the caller sends one made of letters, digits and `. _ : -`, up to 128 characters, it is kept, so you can follow a request from your own backend. An unexpected error is logged with the same id: search for it when a customer reports a 500.

Keys, headers, bodies, query strings and customer ids are not logged. The route is a pattern (`/v1/customers/:id`), because a checkout or portal link's id is all it takes to open it.

## Deleting a customer

`DELETE /v1/customers/:id` erases a customer's id, name, email, event properties, idempotency keys, remembered wallets, portal links and spend keys. Invoices, payments and usage quantities stay, under a random id that the response returns once. Payments keep their transaction signature and wallet address, which are public on Solana in any case.

It answers `409 customer_delete_blocked` while the customer has a paid subscription that has not ended, or a payment is still being confirmed. It cannot be undone. Backups made before still hold the customer until you prune them (30 days with `scripts/backup`). A later `check` or `track` with the same id creates a new customer on the default plan.

## Keys and custody

- The **merchant wallet** owns the on-chain plans and receives every payment. Its key never touches the server: plans are published from the dashboard with a browser wallet or from the CLI on your machine.
- The **puller** is a hot wallet on the server. It can only pull into the merchant's wallet (the plan's destination list) and only up to each customer's signed ceiling. Keep just enough SOL in it for fees and rent: about 0.0027 SOL per new subscriber, and a few thousand lamports per pull.

## Before real money: mainnet checklist

1. Switch the dashboard to **Live** and create a live key under **API keys**.
2. Set `NUMMO_LIVE_PULLER_KEY` to a **new** keypair (`nummo wallet new`), funded with a little mainnet SOL. Never reuse the devnet puller.
3. Set `NUMMO_LIVE_RPC_URL` to a provider's endpoint, and `NUMMO_PUBLIC_URL` to your HTTPS address.
4. Push the config with the live key, and publish the paid plans from a merchant wallet you control (a hardware wallet is a good idea). The ceiling you publish is permanent for that version: check it.
5. Start with small amounts: a plan priced at 1 USDC with a short period, subscribed from your own second wallet. Watch one renewal and run `nummo verify`.
6. Register a webhook endpoint and confirm deliveries in the dashboard.
7. Back up Postgres (above). The chain holds the money and the subscriptions, but the ledger (credits, usage, invoices) lives in your database.
8. If other people will have accounts on your copy, fill in the Terms and Privacy Policy, which are served at `/terms` and `/privacy`. They are a starting point, not legal advice. All of this is yours to decide, in `apps/web/src/site/legal.tsx`:
   - `operator`: the person or company that runs the service.
   - `contact`: a private address for questions, deletion requests and security reports. It is a public GitHub issue now.
   - `governingLaw`: it says India now. Check that it is yours.
   - `effective`: the date your version takes effect.
   - Privacy Policy, section 6: name your host and your email provider.
   - Privacy Policy, section 7: check that the retention times match your logs and backups.
9. Set `NUMMO_ALERT_WEBHOOK_URL` and `NUMMO_HEARTBEAT_URL` on the worker, and set `NUMMO_RECONCILE_EVERY=15m` unless you pay for RPC (below).

### Variables for live mode

On both the API and the worker (the worker needs no `BETTER_AUTH_SECRET`):

| Variable | Value |
| --- | --- |
| `NUMMO_LIVE_PULLER_KEY` | The new mainnet puller's keypair, as a JSON byte array. A secret: whoever holds it can spend the puller's SOL (not your customers' USDC, which the program only lets it move to your merchant wallet). |
| `NUMMO_LIVE_RPC_URL` | A mainnet RPC endpoint, e.g. Helius `https://mainnet.helius-rpc.com/?api-key=...`. The public endpoint rate-limits and is not for production. |
| `NUMMO_PUBLIC_URL` | Your HTTPS address (already set for test mode). Published plans carry it on-chain for good. |
| `NUMMO_LIVE_PRIORITY_FEE` | Optional; 10000 micro-lamports per compute unit by default. Raise it if pulls are slow to land when the network is busy. |
| `NUMMO_RECONCILE_EVERY` | `15m` on the free RPC tier (see costs). |

`NUMMO_LIVE_MINT` defaults to mainnet USDC; leave it unset. Then restart both services: the API log prints `live: settling on mainnet ...`.

### What mainnet costs

At about 74 USD per SOL (November 2026):

| Item | Cost | Paid by |
| --- | --- | --- |
| Hosting (API, worker, Postgres: three small processes, always on) | Depends on the host; roughly 5 to 10 USD a month on a small server or an entry-level platform plan | You |
| Each new subscriber (rent for the on-chain records, plus fees) | 0.0026 SOL, about 0.20 USD, once | The puller |
| Each pull (renewal, overage, top-up) | about 0.000006 SOL with the default priority fee, well under 0.001 USD | The puller |
| Each agent payment (x402 or MPP) | about 0.00001 SOL | The puller |
| Publishing a plan version | a few thousandths of a SOL in rent | The merchant wallet |
| RPC | Helius free plan: 1M credits a month at 10 requests a second, then 49 USD a month | You |
| Email, uptime checks, heartbeats, off-site backups | 0 USD on the free tiers above | You |
| USDC to test with | whatever you charge yourself: 5 to 10 USD is plenty | Your test wallet (it comes back to your merchant wallet) |

Fund the puller with 0.1 SOL (about 7.50 USD) to start: that covers about 35 new subscribers and thousands of pulls. Keep only a little more than you need in it.

RPC use is driven by reconciliation, which reads each live subscription from the chain (about 2 calls) on every pass. Every 2 minutes, that is about 43,000 calls a month per subscriber, so the free 1M credits run out at about 23 subscribers. Every 15 minutes, it is about 5,800 a month per subscriber, or about 170 subscribers on the free plan. Settlement passes only touch the chain when a payment is due.

Stablecoin payments have tax and regulatory consequences that depend on where you and your customers are. nummo is non-custodial software and does not handle them; get professional advice before charging real customers.
