/** Autopay charges under /v1 (docs/guide/billing-flows.md, "Autopay charges"). */

import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";
import { createCharge, type Db, getCharge, listCharges, type Scope, voidCharge } from "@usenummo/db";
import { type Chains, getAutopayStatus } from "@usenummo/settlement";
import { listQueries, readQuery } from "./queries.ts";
import { schemas } from "./schemas.ts";

type Vars = { Variables: { scope: Scope } };

export function chargeRoutes(db: Db, chains: Chains, body: <T extends z.ZodType>(c: Context, schema: T) => Promise<z.infer<T>>) {
  const app = new Hono<Vars>();
  app.post("/charges", async (c) => {
    const b = await body(c, schemas.charge);
    return c.json(await createCharge(db, c.get("scope"), { ...b, amount: BigInt(b.amount) }), 201);
  });
  app.get("/charges", async (c) => c.json(await listCharges(db, c.get("scope"), readQuery(c.req.query(), listQueries.charges))));
  app.get("/charges/:id", async (c) => c.json(await getCharge(db, c.get("scope"), c.req.param("id"))));
  app.post("/charges/:id/void", async (c) => c.json(await voidCharge(db, c.get("scope"), c.req.param("id"))));
  app.get("/customers/:id/autopay", async (c) => c.json(await getAutopayStatus(db, chains, c.get("scope"), c.req.param("id"))));
  return app;
}
