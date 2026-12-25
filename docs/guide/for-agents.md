# nummo for coding agents

A coding agent can add nummo to an app without an account: it makes an organization with a test key, writes the pricing, wires up `check` and `track`, and hands the organization to you when there is something to look at. Paste this into your agent, with your server's address:

> Read https://your-nummo.example/skill.md and add nummo to this project.

Agents that pay for your API are a different subject: see [Agents paying per request](billing-flows.md#agents-paying-per-request).

## What the server publishes

| URL | What |
| --- | --- |
| `/llms.txt` | What nummo is, and where everything below is |
| `/skill.md` | Adding nummo to an app, step by step |
| `/auth.md` | The no-account contract: endpoints, limits, errors |
| `/openapi.json` | The REST API as OpenAPI 3.1, generated from the schemas the routes parse with |
| `/mcp` | The MCP server |

They use `NUMMO_PUBLIC_URL` for every link, so set it on a self-hosted copy.

## An organization without an account

```bash
npx nummo init --agent --api https://your-nummo.example --name "My app" --env .env
```

This stores the key for the CLI (mode 0600), adds `NUMMO_SECRET_KEY` and `NUMMO_API_URL` to `.env`, and writes a starter `nummo.config.ts` unless there is one. It prints no secret, because an agent's output ends up in a chat log. It refuses to replace a key that is already there.

Over HTTP it is `POST /agent/provision {"name":"My app"}`, which returns the key and a claim token once.

An unclaimed organization works like any other in the test environment, on devnet. It can never have a live key.

### Taking it over

`npx nummo claim`, or `POST /agent/claim-link` with the key or the claim token, returns a link that works for 24 hours. Open it, sign in or sign up, and confirm: you are the owner. The agent's key keeps working until you revoke it under **API keys**. The first claim ends every other link and the claim token.

Whoever opens the link first owns the organization, so treat it like a password. And only claim an organization you asked an agent to make: whoever made it still holds its test key and can see its test data.

## The MCP server

It takes a secret key as its bearer token. In Claude Code:

```bash
claude mcp add --transport http nummo https://your-nummo.example/mcp --header "Authorization: Bearer $NUMMO_SECRET_KEY"
```

| Tools that read | Tools that change something |
| --- | --- |
| `get_pricing_config`, `list_plans` | `apply_pricing_config` (a dry run unless told otherwise) |
| `list_customers`, `get_customer`, `check` | `track`, `grant_balance` |
| `preview_plan_change` | `attach_plan` |
| `list_events`, `verify` | `create_portal_link`, `create_topup_link` |

`apply_pricing_config`, `track`, `attach_plan` and `grant_balance` are marked destructive, so a client that asks before such calls will ask.

- **Read-only:** add `?readonly=true` to the URL, or the header `X-Nummo-Read-Only: true`. Only the left column is offered.
- **Live keys** get only the left column too. To let an agent change real customers and prices, add `?live_writes=true` or `X-Nummo-Live-Writes: true`. Read-only wins if both are set.

Customers' names, emails and event properties are text other people wrote. The server tells agents to treat them as data; with a live key, read-only is the safer setting for an agent that reads them.

Requests count against the key's normal API rate limit.

## Webhooks on localhost

```bash
npx nummo webhooks listen --forward http://localhost:3000/hook
```

It reads new events every two seconds from `GET /v1/webhook/events` and POSTs them as nummo would, with the same body and `X-Nummo-Signature`. It signs with `--secret`, or your registered endpoint's secret, or a new one, and prints which. An event your server refuses is shown and not sent again, and your registered endpoint still gets its own copy.

## Making your own API findable

`discovery` in the SDK builds the two files agents look for on *your* origin, from the prices in your pricing config:

```ts
import { discovery } from "@usenummo/sdk";
import config from "./nummo.config.ts";

const { openapi, llmsTxt } = discovery({
  baseUrl: "https://api.example.com",
  title: "Example AI",
  payPerUse: config.payPerUse,
  topUps: config.topUps,
  routes: [
    { method: "POST", path: "/chat", summary: "Ask a question", featureId: "message", request: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } },
    { method: "POST", path: "/credits", summary: "Buy credits", topUp: "credits" },
  ],
});

app.get("/openapi.json", (c) => c.json(openapi, 200, { "cache-control": "max-age=300" }));
app.get("/llms.txt", (c) => c.text(llmsTxt));
```

Prices follow the [MPP discovery draft](https://github.com/tempoxyz/mpp-specs/tree/main/specs/extensions): `x-service-info` on the document and `x-payment-info.offers[]` on each paid route. A route naming a feature without a price is an error, not a free route. The 402 your route answers is always what counts, so gate it with `paywall`. Pass `network: "devnet"` while you use a test key.

## Settings, when you host nummo

| Setting | Default | |
| --- | --- | --- |
| `NUMMO_PROVISION` | on | `off` refuses to make organizations without an account. Claiming still works |
| `NUMMO_PROVISION_PER_IP` | 5 | Organizations an hour per client IP, counted in the API process |
| `NUMMO_PROVISION_PER_HOUR` | 60 | Organizations an hour in total, counted in Postgres |

`NUMMO_RATE_LIMIT=off` lifts both limits. Unclaimed organizations are kept: nothing deletes them.
