/**
 * What a coding agent reads: /llms.txt (what is where), /auth.md (getting a key
 * with no account) and /skill.md (adding nummo to an app), plus /openapi.json.
 * Every URL in them is this server's own, so a self-hosted copy describes
 * itself. A test runs the config and the REST calls these files show.
 */

import { Hono } from "hono";
import { TOOLS } from "./mcp.ts";
import { openApiDocument } from "./openapi.ts";

const GUIDE = "https://github.com/ommgh/nummo/blob/master/docs/guide";

export const llmsTxt = (url: string) => `# nummo

> Open-source usage billing and entitlements, settled in USDC on Solana. Plans, credit balances and a usage ledger with \`check\` and \`track\`. Customers sign once at checkout, need no SOL, and can never be charged more than the ceiling they signed.

A coding agent can start with no account: \`POST ${url}/agent/provision\` returns a test key at once, and a person claims the organization later.

## For coding agents

- [skill.md](${url}/skill.md): add nummo to an app, step by step
- [auth.md](${url}/auth.md): get a test key without an account, and hand the organization to a person
- [openapi.json](${url}/openapi.json): the REST API, OpenAPI 3.1
- MCP server: \`${url}/mcp\` (Streamable HTTP, \`Authorization: Bearer <secret key>\`), with ${TOOLS.length} tools: ${TOOLS.map((t) => t.name).join(", ")}

## Guides

- [Pricing config](${GUIDE}/pricing-config.md): features, plans, credit systems, overage, top-ups, pay per use, per-model token prices
- [Billing flows](${GUIDE}/billing-flows.md): gating, upgrades, top-ups, the portal, failed payments, webhooks
- [Agents](${GUIDE}/for-agents.md): provisioning, claiming and the MCP server in full
- [Self-hosting](${GUIDE}/deploy.md): running your own copy, and going to mainnet

## Packages

- \`@usenummo/sdk\`: TypeScript client (Node 22.18+)
- \`@usenummo/config\`: pricing as code
- \`nummo\`: the CLI
`;

export const authMd = (url: string) => `# Getting access to nummo without an account

You are a coding agent and need a nummo key. You can make an organization yourself, use it straight away, and let the person you work for take it over later. No email, browser or wallet is needed.

## 1. Provision

\`\`\`bash
curl -sS -X POST ${url}/agent/provision -H 'content-type: application/json' -d '{"name":"My app"}'
\`\`\`

\`name\` is 1 to 80 characters; the person sees it when they claim. The answer (201):

\`\`\`json
{
  "orgId": "org_...",
  "name": "My app",
  "env": "test",
  "secretKey": "nummo_sk_test_...",
  "claimToken": "nummo_claim_...",
  "apiUrl": "${url}",
  "mcpUrl": "${url}/mcp",
  "docs": "${url}/skill.md"
}
\`\`\`

\`secretKey\` and \`claimToken\` are shown once. Write \`secretKey\` to the app's untracked env file as \`NUMMO_SECRET_KEY\`, with \`NUMMO_API_URL=${url}\`. Keep \`claimToken\` out of the repository too: whoever holds it can take the organization. Do not print either in chat.

The CLI does all of this without showing the key, and writes a starter pricing config:

\`\`\`bash
npx nummo@latest init --agent --api ${url} --name "My app" --env .env
\`\`\`

## 2. Use it

Send \`Authorization: Bearer <secretKey>\` to \`${url}/v1/...\` ([openapi.json](${url}/openapi.json)) or to the MCP server at \`${url}/mcp\`. The key does everything a test key made by a signed-up user does. It is for the test environment: Solana devnet, no real money. Then follow [skill.md](${url}/skill.md).

## 3. Hand it over

When there is something to show, get a link for the person:

\`\`\`bash
curl -sS -X POST ${url}/agent/claim-link -H "authorization: Bearer $NUMMO_SECRET_KEY"
\`\`\`

Without the key, send \`{"claimToken":"nummo_claim_..."}\` as JSON instead. \`npx nummo@latest claim\` does the same. The answer is \`{ "claimUrl", "expiresAt" }\`. Give \`claimUrl\` to that person only: they open it, sign in or sign up, and confirm, and they are the owner. The link lasts 24 hours and you can ask for another. The first claim ends every other link and the claim token.

Your key keeps working after the claim. The owner can see and revoke it in the dashboard.

## What an unclaimed organization cannot do

It cannot have a live key (\`nummo_sk_live_...\`), so it can never take real money. After the claim, the owner makes live keys in the dashboard at ${url}/dashboard/keys. You cannot make one, and should not ask for one to be pasted into chat.

## Limits and errors

- A few organizations an hour per IP address, and a low total an hour for everyone. One organization per project is enough: before provisioning, look for \`NUMMO_SECRET_KEY\` in the environment.
- On \`429\`, do not loop. Wait for \`Retry-After\`, or ask the person to sign up at ${url}/sign-up and create a test key.
- If a key that worked starts to answer \`401\`, it was revoked. Tell the person; do not provision a replacement, because the customers and pricing would be left behind.

Errors are \`{ "error": { "code", "message" } }\`.

| Code | Status | Meaning |
| --- | --- | --- |
| \`invalid_request\` | 400 | The message names the field |
| \`unauthorized\` | 401 | Missing, wrong or revoked key |
| \`forbidden\` | 403 | Provisioning is turned off on this server |
| \`claim_not_found\` | 404 | The claim token or link has expired or was used |
| \`already_claimed\` | 409 | The organization has an owner; they manage it in the dashboard |
| \`rate_limited\` | 429 | Wait for \`Retry-After\` |
`;

/** The config skill.md shows. A test applies it. */
const SKILL_CONFIG = `import { defineConfig, feature, plan, usdc } from "@usenummo/config";

const message = feature({ id: "message", type: "metered" });
const image = feature({ id: "image", type: "metered" });
// One balance that both draw from. Code names the feature; nummo converts it to credits.
const credits = feature({
  id: "credits",
  type: "credit_system",
  rates: [
    { feature: message.id, credits: 1 },
    { feature: image.id, credits: 10 },
  ],
});

export default defineConfig({
  features: [message, image, credits],
  plans: [
    // Every new customer starts on the default plan. It must be free.
    plan({ id: "free", version: 1, name: "Free", default: true, items: [{ feature: credits.id, included: 100, reset: "30d" }] }),
    plan({
      id: "pro",
      version: 1,
      name: "Pro",
      price: { amount: usdc("20"), period: "30d" },
      items: [{ feature: credits.id, included: 1000, reset: "period", overage: { price: usdc("0.01"), per: 1, cap: usdc("50") } }],
    }),
  ],
  topUps: [{ feature: credits.id, price: usdc("1"), per: 100 }],
  // What an agent with no account pays per request.
  payPerUse: [{ feature: message.id, price: usdc("0.01") }],
  // payTo: "<the merchant's Solana address>",  // needed for topUps and payPerUse until a plan is published
});
`;

export const skillMd = (url: string) => `---
name: nummo
description: Add usage billing, credits, subscriptions and entitlements to an app with nummo, settled in USDC on Solana. Use when the user wants to charge for usage, limit features by plan, sell credits, or charge AI agents per request.
---

# Add nummo to an app

nummo answers "may this customer do this?" (\`check\`), records what they did (\`track\`) and collects USDC. You write the pricing in \`nummo.config.ts\`; the app calls the SDK from its server. The API is at ${url}.

## 1. Get a key and a config

Look for \`NUMMO_SECRET_KEY\` in the project's environment first. If there is none, make a test organization; no account is needed ([auth.md](${url}/auth.md)):

\`\`\`bash
npm install @usenummo/sdk @usenummo/config      # Node 22.18+
npx nummo@latest init --agent --api ${url} --name "My app" --env .env
\`\`\`

This stores the key for the CLI, adds \`NUMMO_SECRET_KEY\` and \`NUMMO_API_URL\` to \`.env\` (make sure git ignores it), and writes \`nummo.config.ts\`. Never print the key or use it in browser code.

With a key already: \`npx nummo@latest login --key "$NUMMO_SECRET_KEY" --api ${url}\` and \`npx nummo@latest init\`.

## 2. Write the pricing

Ask the user what they charge for and how much; do not invent prices. The shape:

\`\`\`ts
// nummo.config.ts
${SKILL_CONFIG}\`\`\`

\`\`\`bash
npx nummo@latest push --yes    # without --yes it shows the changes and asks
\`\`\`

- Money is \`usdc("20")\`. Periods are days or hours (\`"30d"\`); there are no calendar months.
- The price, period and overage of a plan version cannot change, because customers sign them. Add the next \`version\`.
- Per-model token prices, automatic top-ups and add-ons: ${GUIDE}/pricing-config.md

## 3. Gate and record usage

\`\`\`ts
import { Nummo } from "@usenummo/sdk";
export const nummo = new Nummo(); // reads NUMMO_SECRET_KEY and NUMMO_API_URL

const { allowed } = await nummo.check({ customerId: user.id, featureId: "message" });
if (!allowed) return showUpgrade();
const reply = await answer();
await nummo.track({ customerId: user.id, featureId: "message", value: 1, idempotencyKey: requestId });
\`\`\`

- \`customerId\` is the app's own user or team id. New ones are created on the default plan.
- Take \`customerId\` from the server's session, never from the request body.
- For a cheap action, \`check({ ..., sendEvent: true })\` does both in one call.
- For a cost known only afterwards, hold it: \`check({ ..., requiredBalance: 40, lock: { lockId, expiresAt } })\`, then \`nummo.balances.finalize({ lockId, action: "confirm", overrideValue: used })\`.
- If nummo cannot be reached, \`check\` allows and \`track\` is sent later. List features to refuse instead in \`new Nummo({ failClosed: ["image"] })\`.

## 4. Sell a plan

\`\`\`ts
const { checkoutUrl } = await nummo.attach({ customerId: user.id, planId: "pro", successUrl: "https://app.example.com/billing" });
if (checkoutUrl) return redirect(checkoutUrl);   // the customer connects a wallet and signs once

const { url } = await nummo.portal({ customerId: user.id, returnUrl: "https://app.example.com/settings" }); // plan, receipts, cancel
\`\`\`

A paid plan must be published on Solana before it can be sold (\`plan_not_published\` until then). That takes the merchant's wallet, so it is the user's step: **Plans**, then **Publish with wallet**, at ${url}/dashboard/plans once they have claimed the organization. Until then, test with \`attach({ ..., skipPayment: true })\`, which test keys may use.

## 5. Webhooks (optional)

\`check\` already reflects payments, so webhooks are only for notifications and for copying state.

\`\`\`ts
import { verifyWebhook } from "@usenummo/sdk";

const body = await request.text();               // the raw body, before parsing
if (!(await verifyWebhook(body, request.headers.get("x-nummo-signature"), process.env.NUMMO_WEBHOOK_SECRET!))) {
  return new Response("bad signature", { status: 400 });
}
const event = JSON.parse(body);                  // { id, type, env, createdAt, data }; may arrive twice, so key on id
\`\`\`

\`\`\`bash
npx nummo@latest webhooks listen --forward http://localhost:3000/hook   # development; prints the signing secret
\`\`\`

In production register the endpoint once: \`await nummo.webhooks.set("https://app.example.com/hook")\` returns the secret.

## 6. Charge other agents per request (optional)

\`\`\`ts
const gate = nummo.paywall({ featureId: "message", identify: (req) => userIdFrom(req) });
app.post("/chat", gate.hono(), handler);         // Hono; gate.fetch(handler) wraps a web-style handler
\`\`\`

A signed-in customer is served from their balance. Anyone else gets a 402 they can pay in USDC over x402 or MPP, at the \`payPerUse\` price.

## 7. Check it, then hand it over

- \`npx nummo@latest customers get <id>\` shows the balance move after a \`track\`.
- The MCP server at ${url}/mcp has the same key as its bearer token, and tools to read and change plans, customers and usage. \`?readonly=true\` leaves only the reading ones.
- \`npx nummo@latest claim\` prints a link. Give it to the user: they sign in and own the organization, and your key keeps working. Live keys, for real USDC, exist only after that, and only they can make them.

## When something is refused

| Code | What to do |
| --- | --- |
| \`feature_not_found\`, \`plan_not_found\` | The id is not in the pushed config. Push it, or fix the id |
| \`version_required\` | A frozen price changed. Add the plan again with the next \`version\` |
| \`plan_not_published\` | The user publishes it (step 4), or test with \`skipPayment\` |
| \`topup_not_available\`, \`pay_per_use_not_available\` | Add the feature to \`topUps\` or \`payPerUse\`, and set \`payTo\` |
| \`settlement_unavailable\` | This server has no payment wallet for the environment. An operator sets it up |
| \`rate_limited\` | Wait for \`Retry-After\`. The SDK already retries \`track\` |

Every REST route: ${url}/openapi.json. Longer guides: ${GUIDE}/billing-flows.md
`;

export function agentDocs(publicUrl: string) {
  const app = new Hono();
  const file = (path: string, type: string, text: string) =>
    app.get(path, (c) => c.body(text, 200, { "content-type": `${type}; charset=utf-8`, "cache-control": "public, max-age=300" }));
  file("/llms.txt", "text/plain", llmsTxt(publicUrl));
  file("/auth.md", "text/markdown", authMd(publicUrl));
  file("/skill.md", "text/markdown", skillMd(publicUrl));
  file("/openapi.json", "application/json", JSON.stringify(openApiDocument(publicUrl)));
  return app;
}
