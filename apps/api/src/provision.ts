/**
 * Accounts for coding agents, mounted at /agent. The contract an agent reads is
 * /auth.md (./agent-docs.ts); the rules are in packages/db/src/provision.ts.
 *
 *   POST /agent/provision      { name }        an org, a test key, a claim token. No account.
 *   POST /agent/claim-link     key or token    a link for a person to open
 *   POST /agent/claim/preview  { token }       what the link hands over (the claim page)
 *   POST /agent/claim          { token }       the signed-in person becomes the owner
 *
 * The first is an unauthenticated write, so it has two limits: a few an hour
 * per IP, counted in this process, and a low total an hour, counted in Postgres
 * so that a restart or a second instance does not reset it.
 *
 * Settings: NUMMO_PROVISION=off turns provisioning off (claiming still works).
 * NUMMO_PROVISION_PER_IP and NUMMO_PROVISION_PER_HOUR set the limits, 5 and 60
 * by default. NUMMO_RATE_LIMIT=off lifts both.
 */

import { type Context, Hono } from "hono";
import { z } from "zod";
import { claimOrg, createClaimLink, type Db, kv, NummoError, previewClaim, provisionOrg, resolveApiKey } from "@usenummo/db";
import type { Auth } from "./auth.ts";
import { clientIp, limited, TokenBuckets } from "./rate-limit.ts";

const HOUR_MS = 3_600_000;

export type ProvisionLimits = { perIpPerHour: number; perHour: number };
export type ProvisionSettings = { enabled: boolean; limits: ProvisionLimits | false };

export function provisionSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): ProvisionSettings {
  const count = (name: string, fallback: number) => {
    const n = Number(env[name] ?? fallback);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number of organizations per hour, 1 or more`);
    return n;
  };
  const limits = { perIpPerHour: count("NUMMO_PROVISION_PER_IP", 5), perHour: count("NUMMO_PROVISION_PER_HOUR", 60) };
  return { enabled: env.NUMMO_PROVISION !== "off", limits: env.NUMMO_RATE_LIMIT === "off" ? false : limits };
}

const claimToken = z.string().min(1).max(200);
// The name is shown to whoever opens the claim link, so it is one short line of printable text.
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u, "must be one line of printable text");

/** One more organization this hour, or the seconds until the next hour when the total is used up. */
async function takeGlobal(db: Db, perHour: number, now = Date.now()): Promise<number> {
  const hour = Math.floor(now / HOUR_MS);
  const end = (hour + 1) * HOUR_MS;
  return kv.update<number>(
    db,
    `agent-provisioned:${hour}`,
    (current) => {
      const used = Number(current ?? 0);
      return used >= perHour ? { op: "noop", result: Math.ceil((end - now) / 1000) } : { op: "set", value: String(used + 1), result: 0 };
    },
    () => new Date(end),
  );
}

export function agentRoutes(db: Db, opts: { publicUrl: string; auth: Auth; ipHeader: string; settings: ProvisionSettings }) {
  const app = new Hono();
  const { limits } = opts.settings;
  const perIp = limits ? new TokenBuckets({ perSecond: limits.perIpPerHour / 3600, burst: limits.perIpPerHour }) : null;
  const claims = limits ? new TokenBuckets({ perSecond: 0.5, burst: 30 }) : null;

  const parse = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> => {
    // JSON only: a cross-site form cannot send it, which protects the claim made with a session cookie.
    if (!c.req.header("content-type")?.startsWith("application/json")) throw new NummoError("invalid_request", "send JSON (content-type: application/json)");
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new NummoError("invalid_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    return parsed.data;
  };
  const takeClaim = (c: Context) => {
    const wait = claims?.take(clientIp(c, opts.ipHeader));
    if (wait) limited(wait);
  };

  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  app.post("/provision", async (c) => {
    if (!opts.settings.enabled) throw new NummoError("forbidden", `this server does not create organizations without an account; sign up at ${opts.publicUrl}/sign-up`);
    const b = await parse(c, z.object({ name }));
    if (limits) {
      const wait = perIp!.take(clientIp(c, opts.ipHeader)) || (await takeGlobal(db, limits.perHour));
      if (wait) limited(wait);
    }
    const p = await provisionOrg(db, b.name);
    return c.json(
      {
        orgId: p.orgId,
        name: p.name,
        env: "test",
        secretKey: p.key,
        claimToken: p.claimToken,
        apiUrl: opts.publicUrl,
        mcpUrl: `${opts.publicUrl}/mcp`,
        docs: `${opts.publicUrl}/skill.md`,
      },
      201,
    );
  });

  app.post("/claim-link", async (c) => {
    takeClaim(c);
    const header = c.req.header("authorization");
    let by: { orgId: string } | { claimToken: string };
    if (header) {
      const scope = await resolveApiKey(db, header.replace(/^Bearer\s+/i, "").trim());
      if (!scope) throw new NummoError("unauthorized", "missing or invalid API key");
      by = { orgId: scope.orgId };
    } else {
      by = await parse(c, z.object({ claimToken }));
    }
    const link = await createClaimLink(db, by);
    // In the fragment, which browsers do not send: the token stays out of access logs and Referer headers.
    return c.json({ claimUrl: `${opts.publicUrl}/claim#${link.token}`, expiresAt: link.expiresAt }, 201);
  });

  app.post("/claim/preview", async (c) => {
    takeClaim(c);
    return c.json(await previewClaim(db, (await parse(c, z.object({ token: claimToken }))).token));
  });

  app.post("/claim", async (c) => {
    takeClaim(c);
    const { token } = await parse(c, z.object({ token: claimToken }));
    const s = await opts.auth.api.getSession({ headers: c.req.raw.headers });
    if (!s) throw new NummoError("unauthorized", "sign in first");
    return c.json(await claimOrg(db, token, s.user.email));
  });

  return app;
}
