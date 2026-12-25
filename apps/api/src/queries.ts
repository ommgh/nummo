/**
 * Query strings of the list endpoints. A value that makes no sense is a 400
 * naming it: passed on, a bad date is a 500 from the database and a bad limit
 * is silently something else. A limit above the maximum is lowered to it.
 */

import { z } from "zod";
import { CHARGE_STATUSES, NummoError } from "@usenummo/db";

/** An optional parameter; `?limit=` with nothing after it counts as absent. */
const param = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

// Postgres text cannot hold a NUL, and says so with an error.
const text = param(z.string().max(255).refine((s) => !s.includes("\0"), "must not contain a NUL character"));
const whole = (min: number, what: string) => param(z.string().regex(/^\d{1,9}$/, what).transform(Number).refine((n) => n >= min, what));
const limit = (max: number) => whole(1, "must be a whole number from 1").transform((n) => (n === undefined ? undefined : Math.min(n, max)));
const time = param(
  z
    .union([z.iso.datetime({ offset: true, local: true }), z.iso.date()], "must be an ISO 8601 date or time, such as 2026-01-31 or 2026-01-31T12:00:00Z (write a + in an offset as %2B)")
    .transform((s) => new Date(s)),
);

export const listQueries = {
  customers: z.object({ search: text, limit: limit(200), offset: whole(0, "must be a whole number from 0") }),
  keys: z.object({ customerId: text, limit: limit(500) }),
  invoices: z.object({ limit: limit(200), cursor: text }),
  charges: z.object({ customerId: text, status: param(z.enum(CHARGE_STATUSES)), limit: limit(200), cursor: text }),
  events: z
    .object({ customerId: text, featureId: text, from: time, to: time, limit: limit(1000), cursor: text })
    .refine((q) => !q.from || !q.to || q.from <= q.to, { path: ["from"], message: "must not be after to" }),
};

export function readQuery<T extends z.ZodType>(raw: Record<string, string>, schema: T): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new NummoError("invalid_request", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
}
