/**
 * Webhook outbox and dispatcher (doc 02, "Webhooks to the merchant").
 *
 * Events are written to `outbox` in the same transaction as the change they
 * describe. The dispatcher leases a batch, POSTs each event to the merchant's
 * endpoint with an HMAC signature, and retries failures with backoff for three days.
 *
 * Signature header, in the style of Stripe's:
 *   X-Nummo-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
 * Signing the timestamp lets receivers reject replays.
 */

import { createHmac, randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, type SQL, sql } from "drizzle-orm";
import { type Db, newId, NummoError, schema, type Scope } from "@usenummo/db";
import { eachLimit, groupBy } from "./concurrency.ts";
import { checkWebhookUrl, postWebhook, type WebhookPolicy, webhookPolicy, WebhookTargetError } from "./webhook-target.ts";

const { outbox, webhookEndpoints } = schema;

export const SIGNATURE_HEADER = "X-Nummo-Signature";
/** With the backoff below, the last attempt comes about three days after the first. */
export const MAX_ATTEMPTS = 23;
/** Longer than a lane can take: its budget plus one request that times out. */
const LEASE_MS = 60_000;

const inScope = (scope: Scope) => and(eq(outbox.orgId, scope.orgId), eq(outbox.env, scope.env));

export function signPayload(secret: string, body: string, timestamp: number): string {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

/** Backoff after the n-th failed delivery: 10s, 20s, 40s ... capped at 6 hours. */
export function backoffMs(attempts: number): number {
  return Math.min(10_000 * 2 ** Math.max(attempts - 1, 0), 6 * 3_600_000);
}

/**
 * Register the endpoint, replacing any other. Events the old endpoint had not
 * received yet go to the new one, starting now.
 */
export async function setWebhookEndpoint(db: Db, scope: Scope, url: string, policy: WebhookPolicy = webhookPolicy()) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new NummoError("invalid_request", "url must be an absolute URL");
  }
  if (scope.env === "live" && parsed.protocol !== "https:") throw new NummoError("invalid_request", "live webhook endpoints must use https");
  try {
    await checkWebhookUrl(parsed, policy);
  } catch (e) {
    if (e instanceof WebhookTargetError) throw new NummoError("invalid_request", e.message);
    throw e;
  }
  const secret = `whsec_${randomBytes(24).toString("base64url")}`;
  const id = newId("whe");
  await db.transaction(async (tx) => {
    const [previous] = await tx
      .update(webhookEndpoints)
      .set({ disabledAt: new Date() })
      .where(and(eq(webhookEndpoints.orgId, scope.orgId), eq(webhookEndpoints.env, scope.env), isNull(webhookEndpoints.disabledAt)))
      .returning();
    await tx.insert(webhookEndpoints).values({ id, ...scope, url: parsed.toString(), secret });
    if (previous) {
      await tx
        .update(outbox)
        .set({ nextAttemptAt: sql`now()` })
        .where(and(inScope(scope), isNull(outbox.deliveredAt), isNull(outbox.deadAt), gte(outbox.nextAttemptAt, previous.createdAt)));
    }
  });
  // The secret is shown here and on GET, so the merchant can configure their receiver.
  return { id, url: parsed.toString(), secret };
}

export async function getWebhookEndpoint(db: Db, scope: Scope) {
  const [e] = await db
    .select()
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.orgId, scope.orgId), eq(webhookEndpoints.env, scope.env), isNull(webhookEndpoints.disabledAt)));
  return e ? { id: e.id, url: e.url, secret: e.secret, createdAt: e.createdAt.toISOString() } : null;
}

export async function deleteWebhookEndpoint(db: Db, scope: Scope) {
  await db
    .update(webhookEndpoints)
    .set({ disabledAt: new Date() })
    .where(and(eq(webhookEndpoints.orgId, scope.orgId), eq(webhookEndpoints.env, scope.env), isNull(webhookEndpoints.disabledAt)));
}

// ------------------------------------------------------------------ delivery log

export type DeliveryState = "pending" | "retrying" | "delivered" | "dead";

const STATE: Record<DeliveryState, SQL> = {
  pending: sql`${outbox.deliveredAt} is null and ${outbox.deadAt} is null and ${outbox.attempts} = 0`,
  retrying: sql`${outbox.deliveredAt} is null and ${outbox.deadAt} is null and ${outbox.attempts} > 0`,
  delivered: sql`${outbox.deliveredAt} is not null`,
  dead: sql`${outbox.deliveredAt} is null and ${outbox.deadAt} is not null`,
};

const deliveryOf = (e: typeof outbox.$inferSelect) => ({
  id: e.id.toString(),
  type: e.eventType,
  createdAt: e.createdAt.toISOString(),
  state: (e.deliveredAt ? "delivered" : e.deadAt ? "dead" : e.attempts > 0 ? "retrying" : "pending") as DeliveryState,
  attempts: e.attempts,
  lastError: e.lastError,
  deliveredAt: e.deliveredAt?.toISOString() ?? null,
  /** When it is tried next, while it still will be. */
  nextAttemptAt: e.deliveredAt || e.deadAt ? null : e.nextAttemptAt.toISOString(),
  payload: e.payload,
});

/** An event id as the log shows it ("123") or as the merchant receives it ("evt_123"). */
function eventId(id: string): bigint | null {
  const m = /^(?:evt_)?(\d{1,18})$/.exec(id);
  return m ? BigInt(m[1]!) : null;
}

/**
 * Webhook events with their delivery state, newest first. `cursor` is the last
 * id of the page before. Each event has every field the dashboard's
 * `webhookStatus` returns, and more.
 */
export async function listWebhookDeliveries(db: Db, scope: Scope, q: { limit?: number; cursor?: string; status?: DeliveryState } = {}) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 200);
  const before = q.cursor ? eventId(q.cursor) : null;
  if (q.cursor && before === null) throw new NummoError("invalid_request", "cursor must be an event id");
  if (q.status && !Object.hasOwn(STATE, q.status)) throw new NummoError("invalid_request", `status must be one of ${Object.keys(STATE).join(", ")}`);
  const rows = await db
    .select()
    .from(outbox)
    .where(and(inScope(scope), before === null ? undefined : lt(outbox.id, before), q.status ? STATE[q.status] : undefined))
    .orderBy(desc(outbox.id))
    .limit(limit + 1);
  const events = rows.slice(0, limit).map(deliveryOf);
  return { events, nextCursor: rows.length > limit ? events.at(-1)!.id : null };
}

/**
 * Send an event again now, whatever became of it, with a fresh set of retries.
 * It keeps its id, so a receiver that already handled it can tell.
 */
export async function resendWebhook(db: Db, scope: Scope, id: string) {
  const n = eventId(id);
  const endpoint = await getWebhookEndpoint(db, scope);
  if (!endpoint) throw new NummoError("invalid_request", "register a webhook endpoint first");
  const [u] = n === null
    ? []
    : await db
        .update(outbox)
        .set({ deliveredAt: null, deadAt: null, attempts: 0, lastError: null, nextAttemptAt: sql`now()` })
        .where(and(inScope(scope), eq(outbox.id, n)))
        .returning();
  if (!u) throw new NummoError("not_found", "no such webhook event");
  return deliveryOf(u);
}

// ------------------------------------------------------------------ dispatcher

export type DispatchReport = { delivered: number; failed: number; dead: number };

/** Due events taken per merchant and pass. */
const PER_ORG = 20;
/** Merchants served at once. */
const LANES = 16;
/** How long a merchant's other events wait when their endpoint did not answer one. */
const LANE_PAUSE_MS = 30_000;
/** Start no more deliveries to one merchant after this long; the rest go back to the queue. */
const LANE_BUDGET_MS = 5_000;

/**
 * Deliver due events. Only events due after the endpoint was registered are
 * sent, so registering an endpoint does not replay history.
 *
 * Each merchant gets its own share of a pass and its own lane, in order. An
 * endpoint that is slow or down holds up its own events and nobody else's: its
 * lane stops at the first request that times out or fails to connect.
 *
 * `fetch` replaces the sender in tests; without it, requests go only where
 * ./webhook-target.ts allows.
 */
export async function dispatchWebhooks(
  db: Db,
  opts: { now?: Date; fetch?: typeof fetch; timeoutMs?: number; batch?: number; policy?: WebhookPolicy } = {},
): Promise<DispatchReport> {
  const now = opts.now ?? new Date();
  const policy = opts.policy ?? webhookPolicy();
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const report: DispatchReport = { delivered: 0, failed: 0, dead: 0 };

  // Lease a batch: push next_attempt_at forward so a second dispatcher skips these rows.
  const leased = await db.transaction(async (tx) => {
    const due = tx
      .select({ id: outbox.id })
      .from(outbox)
      .where(
        and(
          eq(outbox.orgId, webhookEndpoints.orgId),
          eq(outbox.env, webhookEndpoints.env),
          isNull(outbox.deliveredAt),
          isNull(outbox.deadAt),
          lte(outbox.nextAttemptAt, now),
          gte(outbox.nextAttemptAt, webhookEndpoints.createdAt),
        ),
      )
      .orderBy(asc(outbox.nextAttemptAt), asc(outbox.id))
      .limit(opts.batch ?? PER_ORG)
      .as("due");
    const picked = await tx
      .select({ id: due.id })
      .from(webhookEndpoints)
      .innerJoinLateral(due, sql`true`)
      .where(isNull(webhookEndpoints.disabledAt));
    if (picked.length === 0) return [];
    const rows = await tx
      .select({ e: outbox, ep: webhookEndpoints })
      .from(outbox)
      .innerJoin(
        webhookEndpoints,
        and(eq(webhookEndpoints.orgId, outbox.orgId), eq(webhookEndpoints.env, outbox.env), isNull(webhookEndpoints.disabledAt)),
      )
      .where(and(inArray(outbox.id, picked.map((r) => r.id)), isNull(outbox.deliveredAt), isNull(outbox.deadAt), lte(outbox.nextAttemptAt, now)))
      .orderBy(asc(outbox.id))
      .for("update", { of: outbox, skipLocked: true });
    if (rows.length) {
      await tx
        .update(outbox)
        .set({ nextAttemptAt: new Date(now.getTime() + LEASE_MS) })
        .where(inArray(outbox.id, rows.map((r) => r.e.id)));
    }
    return rows;
  });

  /** Returns false if the endpoint did not answer at all. */
  const deliver = async ({ e, ep }: (typeof leased)[number]): Promise<boolean> => {
    const body = JSON.stringify({ id: `evt_${e.id}`, type: e.eventType, env: e.env, createdAt: e.createdAt.toISOString(), data: e.payload });
    const t = Math.floor(Date.now() / 1000);
    let error: string | null = null;
    let answered = false;
    try {
      const headers = { "content-type": "application/json", [SIGNATURE_HEADER]: signPayload(ep.secret, body, t), "user-agent": "nummo-webhooks/0" };
      const status = opts.fetch
        ? (await opts.fetch(ep.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) })).status
        : await postWebhook(ep.url, { headers, body, timeoutMs, policy });
      answered = true;
      if (status >= 300 && status < 400) error = `HTTP ${status} (redirects are not followed)`;
      else if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (err) {
      error = (err as Error).message.slice(0, 500);
    }

    const attempts = e.attempts + 1;
    if (!error) {
      await db.update(outbox).set({ deliveredAt: new Date(), attempts, lastError: null }).where(eq(outbox.id, e.id));
      report.delivered++;
    } else if (attempts >= MAX_ATTEMPTS) {
      await db.update(outbox).set({ attempts, lastError: error, deadAt: new Date() }).where(eq(outbox.id, e.id));
      report.dead++;
    } else {
      await db
        .update(outbox)
        .set({ attempts, lastError: error, nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)) })
        .where(eq(outbox.id, e.id));
      report.failed++;
    }
    return answered;
  };

  await eachLimit(groupBy(leased, ({ e }) => `${e.orgId}/${e.env}`), LANES, async (lane) => {
    const started = Date.now();
    for (const [i, row] of lane.entries()) {
      const answered = await deliver(row);
      const rest = lane.slice(i + 1).map((r) => r.e.id);
      if (rest.length === 0 || (answered && Date.now() - started < LANE_BUDGET_MS)) continue;
      // Give the rest back: soon if the endpoint is merely slow, after a pause if it does not answer.
      await db
        .update(outbox)
        .set({ nextAttemptAt: answered ? now : new Date(now.getTime() + LANE_PAUSE_MS) })
        .where(inArray(outbox.id, rest));
      return;
    }
  });
  return report;
}
