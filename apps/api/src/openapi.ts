/**
 * GET /openapi.json: OpenAPI 3.1 for /v1, for agents and client generators.
 *
 * To add a route: put its body in ./schemas.ts and a line in ROUTES. Request
 * bodies are generated from the zod schemas the routes parse with. A test
 * (openapi.db.test.ts) fails when a /v1 route is missing here, when a line here
 * has no route, or when a route refuses a body differently from its schema.
 */

import { z } from "zod";
import { CHARGE_STATUSES } from "@usenummo/db";
import { schemas } from "./schemas.ts";

type Param = { description: string; schema?: Record<string, unknown> };
type RouteDoc = {
  /** Unique; client generators name the method after it. */
  id: string;
  summary: string;
  description?: string;
  /** The key of the route's body in schemas.ts. */
  body?: keyof typeof schemas;
  query?: Record<string, Param>;
  /** What a successful response holds. */
  returns: string;
  /** The success status, 200 by default. */
  status?: number;
  tag: "Usage" | "Customers" | "Billing" | "Agents" | "Pricing" | "Webhooks";
};

const integer = { type: "integer", minimum: 1 };
const time = { type: "string", format: "date-time" };

/** Every /v1 route, as "METHOD /path" with the path as Hono takes it, without /v1. */
export const ROUTES: Record<string, RouteDoc> = {
  "POST /check": {
    id: "check",
    tag: "Usage",
    summary: "May this customer use this feature?",
    description: "A refusal is a 200 with `allowed: false`, not an error. A customer id seen for the first time is created on the default plan.",
    body: "check",
    returns: "`allowed`, `available`, `balances`, `overage`, `nextResetAt`, and `lock` or `event` when asked for",
  },
  "POST /track": { id: "track", tag: "Usage", summary: "Record usage", body: "track", returns: "The event, what was deducted from which balance, and any overage" },
  "POST /track/batch": { id: "trackBatch", tag: "Usage", summary: "Record up to 1,000 usage events", body: "trackBatch", returns: "`results`, one per event in order" },
  "POST /track/tokens": { id: "trackTokens", tag: "Usage", summary: "Record a model call's tokens at the model's price", body: "tokens", returns: "One event per kind of token" },
  "POST /check/tokens": { id: "checkTokens", tag: "Usage", summary: "May this customer make this model call?", body: "checkTokens", returns: "As `check`, plus `model`" },
  "POST /balances/finalize": { id: "finalizeLock", tag: "Usage", summary: "Confirm or release a balance held by check", body: "finalize", returns: "`lockId`, `status`, and the usage `event` when confirmed" },
  "GET /events": {
    id: "listEvents",
    tag: "Usage",
    summary: "Usage events, newest first",
    query: {
      customerId: { description: "Only this customer" },
      featureId: { description: "Only this feature" },
      from: { description: "At or after this time", schema: time },
      to: { description: "At or before this time", schema: time },
      limit: { description: "Default 100, at most 1,000", schema: integer },
      cursor: { description: "The `nextCursor` of the page before" },
    },
    returns: "`events`, and `nextCursor` for the next page or null on the last",
  },
  "POST /balances": { id: "grantBalance", tag: "Customers", summary: "Grant a balance by hand", body: "grant", status: 201, returns: "The grant" },
  "GET /customers": {
    id: "listCustomers",
    tag: "Customers",
    summary: "Customers with their live plans, newest first",
    query: {
      search: { description: "Part of an id, name or email" },
      limit: { description: "Default 50, at most 200", schema: integer },
      offset: { description: "Customers to skip", schema: { type: "integer", minimum: 0 } },
    },
    returns: "`customers` and the `total` that match",
  },
  "GET /customers/:id": { id: "getCustomer", tag: "Customers", summary: "One customer", returns: "Subscriptions, balances with their grants, pending checkouts and recent invoices" },
  "PUT /customers/:id": { id: "upsertCustomer", tag: "Customers", summary: "Create or update a customer", body: "customer", returns: "The customer" },
  "DELETE /customers/:id": {
    id: "deleteCustomer",
    tag: "Customers",
    summary: "Delete a customer's personal data",
    description: "Erases the name, email, event properties and the id itself; invoices, payments and usage quantities stay under a random id. Cannot be undone. Refused with 409 `customer_delete_blocked` while a paid subscription has not ended or a payment is in flight.",
    returns: "`id`, `deleted: true` and the `anonymizedId` the financial records are now under",
  },
  "GET /customers/:id/invoices": {
    id: "listInvoices",
    tag: "Customers",
    summary: "A customer's invoices, newest first",
    query: {
      limit: { description: "Default 100, at most 200", schema: integer },
      cursor: { description: "The `nextCursor` of the page before" },
    },
    returns: "`invoices` with their lines and payments (transaction signatures), and `nextCursor` for the next page or null on the last",
  },
  "POST /attach": {
    id: "attach",
    tag: "Billing",
    summary: "Put a customer on a plan",
    description:
      "A free plan attaches at once. A paid plan or an upgrade returns `checkoutUrl`, where the customer signs with their wallet. A downgrade is scheduled for the period end. An autopay plan's checkout charges nothing; use `createCharge` afterwards.",
    body: "attach",
    returns: "`status`, `checkoutUrl`, `trial` and `discount` when they apply, and `proration` or `effectiveAt` for a change",
  },
  "POST /preview": { id: "preview", tag: "Billing", summary: "What attaching a plan would do and cost now", body: "preview", returns: "`change`, `dueNow`, `credit`, `effectiveAt`, `signatureRequired`, and `trial` and `discount` when they apply" },
  "POST /charges": {
    id: "createCharge",
    tag: "Billing",
    summary: "Collect an amount from a customer who signed an autopay plan",
    description:
      "Queued, then pulled from the customer's wallet within seconds; listen for `payment.succeeded` and `payment.failed` with kind `charge`. An amount above what is left of the signed cap this period, counting charges still waiting, is refused with 409 `ceiling_exceeded` and `details.remaining`. A customer with nothing signed, or whose last charge failed, is a 409 `autopay_not_available`.",
    body: "charge",
    status: 201,
    returns: "The charge, with its `id` and `status`",
  },
  "GET /charges": {
    id: "listCharges",
    tag: "Billing",
    summary: "Charges, newest first",
    query: {
      customerId: { description: "Only this customer" },
      status: { description: "Only this status", schema: { type: "string", enum: [...CHARGE_STATUSES] } },
      limit: { description: "Default 50, at most 200", schema: integer },
      cursor: { description: "The `nextCursor` of the page before" },
    },
    returns: "`charges`, and `nextCursor` for the next page or null on the last",
  },
  "GET /charges/:id": { id: "getCharge", tag: "Billing", summary: "One charge", returns: "Its `status`, the `payment` with the transaction signature, or the last `failure`" },
  "POST /charges/:id/void": {
    id: "voidCharge",
    tag: "Billing",
    summary: "Drop a charge that has not been collected",
    description: "Refused with 409 `charge_not_voidable` once it is paid or while its transaction is being confirmed.",
    returns: "The charge, now `voided`",
  },
  "GET /customers/:id/autopay": {
    id: "getAutopay",
    tag: "Billing",
    summary: "What a customer signed for autopay and what is left of it",
    returns: "`autopay` with `cap`, `used`, `queued`, `remaining`, `resetsAt` and whether the wallet covers it, or null when nothing is signed",
  },
  "POST /topups": { id: "createTopUp", tag: "Billing", summary: "Start a one-off purchase of a balance", body: "topup", status: 201, returns: "`checkoutUrl` and the `quantity` it buys" },
  "POST /portal": { id: "createPortal", tag: "Billing", summary: "A link to the customer's billing portal, valid for an hour", body: "portal", status: 201, returns: "`url` and `expiresAt`" },
  "GET /verify": { id: "verify", tag: "Billing", summary: "Compare nummo's records with the chain", returns: "`ok` and the `differences`" },
  "POST /pay": {
    id: "pay",
    tag: "Agents",
    summary: "Serve a request from a balance, or price and settle it over x402 or MPP",
    description: "Called by the SDK's `paywall`. Forward the request's payment headers only.",
    body: "pay",
    returns: "`status`: `allowed`, `payment_required` (with the 402 `response` to send as it is) or `paid`",
  },
  "POST /topups/pay": {
    id: "payTopUp",
    tag: "Agents",
    summary: "Sell a credit pack for one x402 or MPP payment",
    description:
      "Called by the SDK's `creditStore`. A wallet's first pack comes with a spend key, shown once. Resending a payment never grants twice.",
    body: "topupPay",
    returns: "`status`: `payment_required` (with the 402 `response` to send as it is), `completed` (`purchase`, `balance`, `key`), `pending`, or `signed_in`",
  },
  "GET /pay/unresolved": { id: "listUnresolvedPayments", tag: "Agents", summary: "Agent payments that may have moved money and are not in the ledger", returns: "`payments`, oldest first" },
  "POST /pay/reconcile": { id: "reconcilePayments", tag: "Agents", summary: "Look those payments up on-chain and record or close them", returns: "How many were `recorded`, `failed` and still `unresolved`" },
  "POST /keys": {
    id: "createSpendKey",
    tag: "Agents",
    summary: "Create a key that spends one customer's balance within limits",
    description: "Limits cannot be changed later; make a new key instead.",
    body: "key",
    status: 201,
    returns: "The key's limits, and `key` itself, shown once",
  },
  "GET /keys": {
    id: "listSpendKeys",
    tag: "Agents",
    summary: "Spend keys, newest first, revoked ones included",
    query: { customerId: { description: "Only this customer" }, limit: { description: "Default 100, at most 500", schema: integer } },
    returns: "`keys`, each with its budget and what is spent of it",
  },
  "DELETE /keys/:id": { id: "revokeSpendKey", tag: "Agents", summary: "Revoke a spend key at once", returns: "`id` and `revokedAt`" },
  "PUT /config": {
    id: "applyConfig",
    tag: "Pricing",
    summary: "Apply a pricing config",
    description: "The document `toDocument` from @usenummo/config writes. Prices, periods and overage terms of an existing plan version cannot change; add a version.",
    body: "config",
    query: { dryRun: { description: "`1` to list the changes without applying them", schema: { type: "string", enum: ["1", "true"] } } },
    returns: "`changes`, each with `kind`, `id` and `action`",
  },
  "GET /plans": { id: "listPlans", tag: "Pricing", summary: "Plan versions and whether each is published on-chain", returns: "`versions`, and the `settlement` network, mint and puller" },
  "POST /plans/:planId/versions/:version/publish": {
    id: "publishPlan",
    tag: "Pricing",
    summary: "Register the on-chain plan created for a version",
    description: "The server checks the plan on-chain first: ceiling, period, mint, puller and destination.",
    body: "publish",
    returns: "The plan's address and owner",
  },
  "GET /webhook": { id: "getWebhook", tag: "Webhooks", summary: "The webhook endpoint", returns: "`endpoint` with its signing secret, or null" },
  "PUT /webhook": { id: "setWebhook", tag: "Webhooks", summary: "Set the webhook endpoint, replacing any other", body: "webhook", returns: "`endpoint` with a new signing secret" },
  "DELETE /webhook": { id: "deleteWebhook", tag: "Webhooks", summary: "Stop sending webhooks", returns: "`endpoint: null`" },
  "GET /webhook/events": {
    id: "listWebhookEvents",
    tag: "Webhooks",
    summary: "Webhook events, whether or not they were delivered",
    description: "For receivers nummo cannot reach, such as localhost. Events are oldest first; the newest `limit` of those after `after`.",
    query: {
      after: { description: "Only events after this event id (evt_…)" },
      limit: { description: "Default 100, at most 500", schema: integer },
    },
    returns: "`events`, each as it is POSTed to the endpoint",
  },
};

/** A zod schema as the JSON Schema of what a caller sends. */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }) as Record<string, unknown>;
  return json;
}

const pascal = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export function openApiDocument(publicUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  const components: Record<string, unknown> = {
    Error: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["code", "message"],
          properties: { code: { type: "string", description: "Stable; branch on this" }, message: { type: "string" }, details: {} },
        },
      },
    },
  };
  for (const [route, doc] of Object.entries(ROUTES)) {
    const [method, path] = route.split(" ") as [string, string];
    const inPath = [...path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1]!, in: "path", required: true, schema: m[1] === "version" ? integer : { type: "string" } }));
    const inQuery = Object.entries(doc.query ?? {}).map(([name, p]) => ({ name, in: "query", description: p.description, schema: p.schema ?? { type: "string" } }));
    if (doc.body) components[`${pascal(doc.body)}Request`] ??= jsonSchema(schemas[doc.body]);
    (paths[`/v1${path.replace(/:(\w+)/g, "{$1}")}`] ??= {})[method.toLowerCase()] = {
      operationId: doc.id,
      tags: [doc.tag],
      summary: doc.summary,
      ...(doc.description ? { description: doc.description } : {}),
      ...(inPath.length + inQuery.length ? { parameters: [...inPath, ...inQuery] } : {}),
      ...(doc.body ? { requestBody: { required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${pascal(doc.body)}Request` } } } } } : {}),
      responses: {
        [doc.status ?? 200]: { description: doc.returns, content: { "application/json": { schema: { type: "object" } } } },
        default: { description: "An error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "nummo",
      version: "1",
      description: `Usage billing and entitlements, settled in USDC on Solana. Quantities are decimal strings; amounts in requests are strings of USDC base units (6 decimals). Guide for coding agents: ${publicUrl}/skill.md`,
    },
    servers: [{ url: publicUrl }],
    security: [{ secretKey: [] }],
    paths,
    components: {
      securitySchemes: { secretKey: { type: "http", scheme: "bearer", description: `A secret key, nummo_sk_test_… or nummo_sk_live_…. Get a test key with no account: ${publicUrl}/auth.md` } },
      schemas: components,
    },
  };
}
