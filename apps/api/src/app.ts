/**
 * The HTTP API (doc 04, REST endpoints). Bodies are JSON; quantities and
 * amounts are decimal strings. Errors are { "error": { "code", "message" } }.
 * A refused `check` is a 200 with `allowed: false`, not an error.
 */

import { Hono } from "hono";
import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import type { z } from "zod";
import { AgentPayments } from "@usenummo/agents";
import {
  applyConfig,
  attach,
  NummoError,
  check,
  checkTokens,
  trackTokens,
  createTopUp,
  deleteCustomer,
  finalize,
  getCustomer,
  grantBalance,
  listCustomers,
  listEventsPage,
  listInvoicesPage,
  listWebhookEvents,
  preview,
  resolveApiKey,
  setCheckoutDiscount,
  track,
  trackBatch,
  upsertCustomer,
  type Db,
  type Scope,
} from "@usenummo/db";
import {
  type Chains,
  createPortalSession,
  defaultSettings,
  getPortal,
  portalChange,
  portalTopUp,
  preparePortalAction,
  submitPortalAction,
  deleteWebhookEndpoint,
  getCheckout,
  getWebhookEndpoint,
  listPlanVersions,
  planMetadata,
  prepareCheckoutTransaction,
  registerPublishedPlan,
  type SettlementSettings,
  setWebhookEndpoint,
  submitCheckout,
  verify,
} from "@usenummo/settlement";
import { CHECKOUT_PAGE } from "./checkout-page.ts";
import { PORTAL_PAGE } from "./portal-page.ts";
import { dashboardApi } from "./dashboard.ts";
import { schemas } from "./schemas.ts";
import { listQueries, readQuery } from "./queries.ts";
import { createLogger, type Logger, requestLog } from "./logging.ts";
import { agentDocs } from "./agent-docs.ts";
import { mcpRoutes } from "./mcp.ts";
import { chargeRoutes } from "./charge-routes.ts";
import { creditRoutes } from "./credit-routes.ts";
import { agentRoutes, type ProvisionSettings, provisionSettingsFromEnv } from "./provision.ts";
import { webApp } from "./web.ts";
import { type Auth, createAuth } from "./auth.ts";
import { clientIp, clientIpHeader, limitByIp, limited, type RateLimits, rateLimitsFromEnv, TokenBuckets } from "./rate-limit.ts";

type Vars = { Variables: { scope: Scope } };

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new NummoError("invalid_request", "body must be JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new NummoError(
      "invalid_request",
      parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
    );
  }
  return parsed.data;
}

const toDate = (v: number | string) => new Date(typeof v === "number" ? v : Date.parse(v));

export type AppOptions = {
  /** Chains per environment. Without one, checkout, publishing and verify answer settlement_unavailable. */
  chains?: Chains;
  settings?: SettlementSettings;
  /** The built web app (apps/web/dist by default); null serves a note instead. */
  webDir?: string | null;
  /** Dashboard accounts; created from the settings when omitted. */
  auth?: Auth;
  /** x402 and MPP payments per request. Without it, /v1/pay answers settlement_unavailable. */
  agents?: AgentPayments;
  /** Request limits (./rate-limit.ts); read from the environment when omitted, false turns them off. */
  rateLimits?: RateLimits | false;
  /** Organizations for agents without an account (./provision.ts); read from the environment when omitted. */
  provision?: ProvisionSettings;
  /** Where requests and errors are logged (./logging.ts). Errors only when omitted. */
  log?: Logger;
};

export function createApp(db: Db, opts: AppOptions = {}) {
  const app = new Hono<Vars>();
  const chains: Chains = opts.chains ?? {};
  const settings = opts.settings ?? defaultSettings();
  const chainFor = (scope: Scope) => {
    const c = chains[scope.env];
    if (!c) throw new NummoError("settlement_unavailable", `settlement is not configured for the ${scope.env} environment (set NUMMO_${scope.env.toUpperCase()}_PULLER_KEY)`);
    return c;
  };

  const log = opts.log ?? createLogger({ quiet: true });
  app.use("*", requestLog(log)); // logs what onError answers with a 500
  const onError: ErrorHandler = (err, c) => {
    if (err instanceof NummoError) {
      if (err.code === "rate_limited") c.header("Retry-After", String((err.details as { retryAfter?: number })?.retryAfter ?? 1));
      return c.json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }, err.status as 400);
    }
    return c.json({ error: { code: "internal", message: "internal error" } }, 500);
  };
  app.onError(onError);
  app.notFound((c) => c.json({ error: { code: "not_found", message: `no route for ${c.req.method} ${c.req.path}` } }, 404));

  app.get("/health", (c) => c.json({ ok: true }));
  // For uptime monitors: also proves the database answers. /health stays cheap for the platform's deploy check.
  app.get("/health/deep", async (c) => {
    const started = Date.now();
    try {
      await (db as unknown as { $client: { query(q: string): Promise<unknown> } }).$client.query("select 1");
      return c.json({ ok: true, db: "ok", dbMs: Date.now() - started });
    } catch (err) {
      log.error("health/deep: database check failed", { error: err });
      return c.json({ ok: false, db: "down" }, 503);
    }
  });

  const limits = opts.rateLimits ?? rateLimitsFromEnv();
  const ipHeader = clientIpHeader();
  const apiBuckets = limits ? new TokenBuckets(limits.api) : null;
  const badKeyBuckets = limits ? new TokenBuckets(limits.badKey) : null;
  if (limits) {
    const read = limitByIp(new TokenBuckets(limits.public), ipHeader);
    const write = limitByIp(new TokenBuckets(limits.chain), ipHeader);
    const publicPages: MiddlewareHandler = (c, next) => (c.req.method === "POST" ? write(c, next) : read(c, next));
    app.use("/checkout/*", publicPages);
    app.use("/portal/*", publicPages);
    app.use("/p/*", read);
    app.use("/dashboard/api/*", limitByIp(new TokenBuckets(limits.dashboard), ipHeader));
  }

  // ---------------------------------------------------------------- hosted checkout (public, keyed by session id)

  app.get("/checkout/:id", (c) => c.html(CHECKOUT_PAGE));
  app.get("/checkout/:id/session", async (c) => c.json(await getCheckout(db, chains, c.req.param("id"))));
  app.post("/checkout/:id/transaction", async (c) => {
    const b = await body(c, schemas.checkoutTx);
    return c.json(await prepareCheckoutTransaction(db, chains, c.req.param("id"), b.wallet));
  });
  app.post("/checkout/:id/discount", async (c) => {
    const b = await body(c, schemas.checkoutDiscount);
    await setCheckoutDiscount(db, c.req.param("id"), b.code);
    return c.json(await getCheckout(db, chains, c.req.param("id")));
  });
  app.post("/checkout/:id/submit", async (c) => {
    const b = await body(c, schemas.checkoutSubmit);
    return c.json(await submitCheckout(db, chains, settings, c.req.param("id"), b.signedTransaction));
  });
  // ---------------------------------------------------------------- customer portal (public, keyed by session id)

  app.get("/portal/:id", (c) => c.html(PORTAL_PAGE));
  app.get("/portal/:id/data", async (c) => c.json(await getPortal(db, chains, c.req.param("id"))));
  app.post("/portal/:id/transaction", async (c) => {
    const b = await body(c, schemas.portalAction);
    return c.json(await preparePortalAction(db, chains, c.req.param("id"), b));
  });
  app.post("/portal/:id/submit", async (c) => {
    const b = await body(c, schemas.checkoutSubmit);
    return c.json(await submitPortalAction(db, chains, settings, c.req.param("id"), b.signedTransaction));
  });
  app.post("/portal/:id/change", async (c) => {
    const b = await body(c, schemas.portalChange);
    return c.json(await portalChange(db, c.req.param("id"), b, settings.publicUrl));
  });
  app.post("/portal/:id/topup", async (c) => {
    const b = await body(c, schemas.portalTopUp);
    return c.json(await portalTopUp(db, chains, c.req.param("id"), { featureId: b.featureId, amount: BigInt(b.amount) }, settings.publicUrl));
  });

  // ---------------------------------------------------------------- merchant dashboard (cookie session)

  const auth = opts.auth ?? createAuth(db, { publicUrl: settings.publicUrl });
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  const agents = opts.agents ?? new AgentPayments(db, {});
  app.route("/dashboard/api", dashboardApi(db, chains, settings, auth, agents).onError(onError));

  // Coding agents: an account without a sign-up, and the files that explain nummo to them.
  app.route("/agent", agentRoutes(db, { publicUrl: settings.publicUrl, auth, ipHeader, settings: opts.provision ?? provisionSettingsFromEnv() }));
  app.route("/", agentDocs(settings.publicUrl));

  // On-chain plan metadata URI.
  app.get("/p/:id", async (c) => {
    const m = await planMetadata(db, c.req.param("id"));
    if (!m) throw new NummoError("not_found", "plan not found");
    return c.json(m);
  });

  const v1 = new Hono<Vars>();
  const authenticate: MiddlewareHandler<Vars> = async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const scope = key ? await resolveApiKey(db, key) : null;
    if (!scope) {
      // Wrong keys are counted per IP; a valid key is never held back by them.
      const wait = badKeyBuckets?.take(clientIp(c, ipHeader));
      if (wait) limited(wait);
      throw new NummoError("unauthorized", "missing or invalid API key");
    }
    const wait = apiBuckets?.take(`${scope.orgId}:${scope.env}`);
    if (wait) limited(wait);
    c.set("scope", scope);
    await next();
  };
  v1.use("*", authenticate);
  app.route("/mcp", mcpRoutes({ db, chains, settings, log, authenticate }));

  v1.post("/check", async (c) => {
    const b = await body(c, schemas.check);
    const r = await check(db, c.get("scope"), {
      ...b,
      lock: b.lock ? { lockId: b.lock.lockId, expiresAt: toDate(b.lock.expiresAt) } : undefined,
    });
    return c.json(r);
  });

  v1.post("/track", async (c) => {
    const b = await body(c, schemas.track);
    return c.json(await track(db, c.get("scope"), { ...b, occurredAt: b.occurredAt ? new Date(b.occurredAt) : undefined }));
  });

  v1.post("/track/batch", async (c) => {
    const b = await body(c, schemas.trackBatch);
    const results = await trackBatch(
      db,
      c.get("scope"),
      b.events.map((e) => ({ ...e, occurredAt: e.occurredAt ? new Date(e.occurredAt) : undefined })),
    );
    return c.json({ results });
  });

  // Agent payments (M4): serve from a balance, answer with a 402 challenge, or settle a payment.
  v1.post("/pay", async (c) => {
    const b = await body(c, schemas.pay);
    return c.json(await agents.pay(c.get("scope"), b));
  });
  v1.route("/", creditRoutes(db, agents, body));
  v1.route("/", chargeRoutes(db, chains, body));

  // Per-model token pricing (M4).
  v1.post("/track/tokens", async (c) => {
    const b = await body(c, schemas.tokens);
    return c.json(await trackTokens(db, c.get("scope"), { ...b, occurredAt: b.occurredAt ? new Date(b.occurredAt) : undefined }));
  });
  v1.post("/check/tokens", async (c) => {
    const b = await body(c, schemas.checkTokens);
    return c.json(await checkTokens(db, c.get("scope"), b));
  });

  v1.post("/balances/finalize", async (c) => c.json(await finalize(db, c.get("scope"), await body(c, schemas.finalize))));

  v1.post("/balances", async (c) => {
    const b = await body(c, schemas.grant);
    return c.json(await grantBalance(db, c.get("scope"), { ...b, expiresAt: b.expiresAt ? new Date(b.expiresAt) : null }), 201);
  });

  v1.post("/attach", async (c) => {
    const b = await body(c, schemas.attach);
    return c.json(await attach(db, c.get("scope"), b, { publicUrl: settings.publicUrl }));
  });

  v1.post("/preview", async (c) => c.json(await preview(db, c.get("scope"), await body(c, schemas.preview))));

  v1.post("/topups", async (c) => {
    const b = await body(c, schemas.topup);
    const scope = c.get("scope");
    const chain = chainFor(scope);
    return c.json(
      await createTopUp(db, scope, { ...b, amount: BigInt(b.amount) }, { publicUrl: settings.publicUrl, reference: () => chain.newReference() }),
      201,
    );
  });

  v1.post("/portal", async (c) => {
    const b = await body(c, schemas.portal);
    return c.json(await createPortalSession(db, c.get("scope"), b, settings.publicUrl), 201);
  });

  v1.get("/customers", async (c) => c.json(await listCustomers(db, c.get("scope"), readQuery(c.req.query(), listQueries.customers))));
  v1.get("/customers/:id", async (c) => c.json(await getCustomer(db, c.get("scope"), c.req.param("id"))));
  v1.put("/customers/:id", async (c) => {
    const b = await body(c, schemas.customer);
    return c.json(await upsertCustomer(db, c.get("scope"), { id: c.req.param("id"), ...b }));
  });
  v1.delete("/customers/:id", async (c) => c.json(await deleteCustomer(db, c.get("scope"), c.req.param("id"))));
  v1.get("/customers/:id/invoices", async (c) => {
    const q = readQuery(c.req.query(), listQueries.invoices);
    await getCustomer(db, c.get("scope"), c.req.param("id")); // 404 for an unknown customer
    return c.json(await listInvoicesPage(db, c.get("scope"), c.req.param("id"), q));
  });

  v1.get("/plans", async (c) => c.json(await listPlanVersions(db, c.get("scope"), chains[c.get("scope").env], settings.publicUrl)));
  v1.post("/plans/:planId/versions/:version/publish", async (c) => {
    const b = await body(c, schemas.publish);
    const version = Number(c.req.param("version"));
    if (!Number.isInteger(version) || version < 1) throw new NummoError("invalid_request", "version must be a positive integer");
    const scope = c.get("scope");
    return c.json(await registerPublishedPlan(db, chainFor(scope), scope, c.req.param("planId"), version, b.address));
  });

  v1.get("/verify", async (c) => {
    const scope = c.get("scope");
    return c.json(await verify(db, chainFor(scope), scope));
  });

  v1.get("/webhook", async (c) => c.json({ endpoint: await getWebhookEndpoint(db, c.get("scope")) }));
  v1.put("/webhook", async (c) => {
    const b = await body(c, schemas.webhook);
    return c.json({ endpoint: await setWebhookEndpoint(db, c.get("scope"), b.url) });
  });
  v1.delete("/webhook", async (c) => {
    await deleteWebhookEndpoint(db, c.get("scope"));
    return c.json({ endpoint: null });
  });

  // For `nummo webhooks listen`: the same events, read instead of delivered.
  v1.get("/webhook/events", async (c) => {
    const { after, limit } = c.req.query();
    const id = after === undefined ? undefined : /^(?:evt_)?(\d{1,18})$/.exec(after)?.[1];
    if (after !== undefined && id === undefined) throw new NummoError("invalid_request", "after must be an event id");
    return c.json({ events: await listWebhookEvents(db, c.get("scope"), { after: id === undefined ? undefined : BigInt(id), limit: Number(limit) || undefined }) });
  });

  v1.get("/events", async (c) => c.json(await listEventsPage(db, c.get("scope"), readQuery(c.req.query(), listQueries.events))));

  v1.put("/config", async (c) => {
    const raw = await c.req.json().catch(() => {
      throw new NummoError("invalid_request", "body must be JSON");
    });
    const dryRun = c.req.query("dryRun") === "1" || c.req.query("dryRun") === "true";
    return c.json(await applyConfig(db, c.get("scope"), raw, { dryRun }));
  });

  app.route("/v1", v1);
  // The website and the dashboard, last: they only answer GETs the routes above did not.
  app.route("/", webApp(opts.webDir));
  return app;
}
