/**
 * Logs: one line per request, and one per unexpected error, joined by a request
 * id. JSON in production, for a log collector; plain text otherwise.
 *
 * A caller's X-Request-Id is kept when it looks like an id, so a request can be
 * followed across services; otherwise one is made. Either way it is returned.
 *
 * What is logged is chosen, not filtered: no headers, bodies or query strings,
 * and the route's pattern in place of the path, because a checkout or portal
 * path holds the only credential for that page. Error text is the exception,
 * since others write it: see `describeError`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { newId, NummoError } from "@usenummo/db";

type Level = "info" | "warn" | "error";
type Fields = Record<string, unknown>;
export type Logger = Record<Level, (msg: string, fields?: Fields) => void>;

/** The request being handled, so that anything logged on its behalf carries its id. */
const current = new AsyncLocalStorage<string>();

export function createLogger(opts: { json?: boolean; quiet?: boolean; write?: (line: string, level: Level) => void } = {}): Logger {
  const json = opts.json ?? process.env.NODE_ENV === "production";
  const write = opts.write ?? ((line, level) => (level === "info" ? process.stdout : process.stderr).write(`${line}\n`));
  const at = (level: Level) => (msg: string, fields: Fields = {}) => {
    if (opts.quiet && level === "info") return;
    const all: Fields = { requestId: current.getStore(), ...fields };
    if (all.error !== undefined) all.error = describeError(all.error);
    const time = new Date().toISOString();
    write(json ? JSON.stringify({ time, level, msg, ...all }) : readable(time, level, msg, all), level);
  };
  return { info: at("info"), warn: at("warn"), error: at("error") };
}

function readable(time: string, level: Level, msg: string, { error, ...fields }: Fields): string {
  const rest = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`);
  const line = [time.slice(11, 23), ...(level === "info" ? [] : [level.toUpperCase()]), msg, ...rest].join(" ");
  return error === undefined ? line : `${line}\n${inspect(error, { depth: 5, breakLength: 120 })}`;
}

/** Keys, tokens, the password in a connection string, and email addresses. */
const SECRETS = /\b(?:nummo_(?:sk|ck|claim)_|whsec_|re_)[\w-]+|\b(?:Bearer|Basic|Payment)\s+[\w.~+/=-]{16,}|(?<=:\/\/[^\s/:@]*:)[^\s@]+(?=@)|(?<![\w/:])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;

export function redact(text: string): string {
  return text.replace(SECRETS, "[redacted]").slice(0, 2_000);
}

/**
 * What is safe to keep of an error. A failed query's message ends in its
 * parameters, which are the caller's body, and Postgres puts values in `detail`;
 * both are left out. The stack repeats the message, so only its frames are kept.
 */
export function describeError(e: unknown, depth = 0): unknown {
  if (!(e instanceof Error)) return redact(typeof e === "string" ? e : inspect(e, { depth: 1 }));
  const { code, constraint, table, cause } = e as Error & { code?: unknown; constraint?: unknown; table?: unknown };
  return {
    name: e.name,
    message: redact(e.message.replace(/\nparams:[\s\S]*$/, "")),
    ...(code === undefined ? {} : { code }),
    ...(constraint === undefined ? {} : { constraint }),
    ...(table === undefined ? {} : { table }),
    stack: (e.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).map((l) => l.trim()),
    ...(cause === undefined || depth >= 3 ? {} : { cause: describeError(cause, depth + 1) }),
  };
}

/** Letters, digits and a little punctuation: nothing that could forge a line or bloat the logs. */
const SANE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The pattern of the route that answered, such as "/v1/customers/:id". */
function routeOf(c: Context): string {
  const routes = matchedRoutes(c);
  const last = routes[c.req.routeIndex];
  // Middleware that refused a request is not the route it was for.
  if (last?.method === "ALL") return (routes.find((r) => r.method === c.req.method && r.path !== "/*") ?? last).path;
  return last?.path ?? "";
}

/** First in the app, so its time covers everything and every response gets the id. */
export function requestLog(log: Logger): MiddlewareHandler {
  return async (c, next) => {
    const given = c.req.header("x-request-id");
    const requestId = given && SANE_ID.test(given) ? given : newId("req");
    const started = performance.now();
    await current.run(requestId, async () => {
      await next();
      c.header("X-Request-Id", requestId);
      const status = c.res.status;
      if (c.error && !(c.error instanceof NummoError)) log.error("request failed", { error: c.error });
      // Platforms ask every few seconds; only a failure says anything.
      if (c.req.path.startsWith("/health") && status === 200) return;
      const who = (c.get("scope") ?? c.get("session")) as { orgId?: string; env?: string } | undefined;
      log.info("request", { method: c.req.method, route: routeOf(c), status, ms: Math.round((performance.now() - started) * 10) / 10, org: who?.orgId, env: who?.env });
    });
  };
}

/**
 * Send console output through the logger, so that what libraries and older code
 * print is JSON too, and passes the same redaction. For the production server.
 */
export function captureConsole(log: Logger) {
  const to = (level: Level) => (...args: unknown[]) => {
    const error = args.find((a) => a instanceof Error);
    const text = args.filter((a) => a !== error).map((a) => (typeof a === "string" ? a : inspect(a, { depth: 1 })));
    log[level](redact(text.join(" ")) || "error", error ? { error } : {});
  };
  Object.assign(console, { log: to("info"), info: to("info"), debug: to("info"), warn: to("warn"), error: to("error") });
}
