/**
 * Reading the webhook events of one org and environment, for
 * `nummo webhooks listen`, which forwards them to a server the dispatcher
 * cannot reach. Reading does not mark an event delivered.
 */

import { and, desc, eq, gt } from "drizzle-orm";
import type { Db, Scope } from "./client.ts";
import { outbox } from "./schema.ts";

/** The newest events after the event with id `after`, oldest first, in the shape the dispatcher POSTs. */
export async function listWebhookEvents(db: Db, scope: Scope, q: { after?: bigint; limit?: number } = {}) {
  const rows = await db
    .select({ id: outbox.id, type: outbox.eventType, createdAt: outbox.createdAt, payload: outbox.payload })
    .from(outbox)
    .where(and(eq(outbox.orgId, scope.orgId), eq(outbox.env, scope.env), q.after === undefined ? undefined : gt(outbox.id, q.after)))
    .orderBy(desc(outbox.id))
    .limit(Math.min(Math.max(Math.trunc(q.limit ?? 100), 1), 500));
  return rows.reverse().map((e) => ({ id: `evt_${e.id}`, type: e.type, env: scope.env, createdAt: e.createdAt.toISOString(), data: e.payload }));
}
