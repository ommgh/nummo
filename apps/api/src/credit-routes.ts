/** Agent credits under /v1: buying packs over x402 and MPP, spend keys, and payments left open (docs/guide/agent-credits.md). */

import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";
import type { AgentPayments } from "@usenummo/agents";
import { createSpendKey, type Db, listSpendKeys, revokeSpendKey, type Scope } from "@usenummo/db";
import { listQueries, readQuery } from "./queries.ts";
import { schemas } from "./schemas.ts";

type Vars = { Variables: { scope: Scope } };

export function creditRoutes(db: Db, agents: AgentPayments, body: <T extends z.ZodType>(c: Context, schema: T) => Promise<z.infer<T>>) {
  const app = new Hono<Vars>();
  // Some of these answers hold a spend key.
  const noStore = (c: Context) => c.header("Cache-Control", "no-store");

  app.post("/topups/pay", async (c) => {
    const { amount, ...b } = await body(c, schemas.topupPay);
    noStore(c);
    return c.json(await agents.topUp(c.get("scope"), { ...b, amount: amount === undefined ? undefined : BigInt(amount) }));
  });

  app.get("/pay/unresolved", async (c) => c.json({ payments: await agents.unresolved(c.get("scope")) }));
  app.post("/pay/reconcile", async (c) => c.json(await agents.reconcile(c.get("scope"))));

  app.post("/keys", async (c) => {
    const b = await body(c, schemas.key);
    noStore(c);
    return c.json(await createSpendKey(db, c.get("scope"), { ...b, expiresAt: b.expiresAt ? new Date(b.expiresAt) : null }), 201);
  });
  app.get("/keys", async (c) => c.json({ keys: await listSpendKeys(db, c.get("scope"), readQuery(c.req.query(), listQueries.keys)) }));
  app.delete("/keys/:id", async (c) => c.json(await revokeSpendKey(db, c.get("scope"), c.req.param("id"))));

  return app;
}
