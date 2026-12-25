/**
 * The worker loop: settlement, reconciliation and webhook delivery on their
 * own cadences. Settlement and reconciliation run separately for `test` and
 * `live`, so a devnet outage or a broken test checkout never holds up real
 * money. Each job takes a Postgres advisory lock, so running two workers is
 * safe; the second one simply skips a job the first is running.
 *
 * Every lock holds a database connection while its job runs, five at most, so
 * the worker needs a pool larger than that (DB_POOL_MAX, default 20).
 */

import { clock, type Db, type Env } from "@usenummo/db";
import type { Alerts } from "./alerts.ts";
import type { Chains } from "./chains.ts";
import { resolveSubmittedCheckouts } from "./checkout.ts";
import { emptyReconcileReport, reconcileEnv, type ReconcileReport } from "./reconcile.ts";
import type { SettlementSettings } from "./settings.ts";
import { emptyTickReport, settleEnv, type TickReport } from "./settle.ts";
import { dispatchWebhooks } from "./webhooks.ts";

const ENVS = ["test", "live"] as const satisfies Env[];

const LOCKS = {
  "settle:live": 7_314_001,
  "reconcile:live": 7_314_002,
  dispatch: 7_314_003,
  "settle:test": 7_314_011,
  "reconcile:test": 7_314_012,
} as const;

/** Run `fn` only if no other worker holds the job's lock. Session-level lock on a dedicated connection. */
async function exclusive<T>(db: Db, job: keyof typeof LOCKS, fn: () => Promise<T>): Promise<T | null> {
  const pool = (db as unknown as { $client: import("pg").Pool }).$client;
  const conn = await pool.connect();
  // The connection sits idle while the job runs. If Postgres drops it, the error arrives here and
  // not on a query; without a listener it would take the process down. The lock is gone then, which
  // is safe: every state change also takes the customer's row lock.
  let broken = false;
  const onError = () => void (broken = true);
  conn.on("error", onError);
  try {
    const r = await conn.query("select pg_try_advisory_lock($1) as ok", [LOCKS[job]]);
    if (!r.rows[0].ok) return null;
    try {
      return await fn();
    } finally {
      if (!broken) await conn.query("select pg_advisory_unlock($1)", [LOCKS[job]]).catch(onError);
    }
  } finally {
    conn.off("error", onError);
    conn.release(broken);
  }
}

/** One settlement pass over one environment: finish in-flight checkouts, then settle every live paid subscription. */
async function settleOne(db: Db, chains: Chains, settings: SettlementSettings, env: Env): Promise<TickReport | null> {
  return exclusive(db, `settle:${env}`, async () => {
    const checkouts = await resolveSubmittedCheckouts(db, chains, clock.now(), env);
    const chain = chains[env];
    const report = chain ? await settleEnv(db, chain, env, settings) : emptyTickReport();
    report.attempted += checkouts.attempted;
    report.errors.push(...checkouts.errors.map((e) => ({ subscriptionId: `checkout ${e.sessionId}`, error: e.error })));
    return report;
  });
}

async function reconcileOne(db: Db, chains: Chains, env: Env, settings?: SettlementSettings): Promise<ReconcileReport | null> {
  const chain = chains[env];
  if (!chain) return null;
  return exclusive(db, `reconcile:${env}`, () => reconcileEnv(db, chain, env, settings));
}

/** Run one pass for both environments side by side. One that throws is reported and does not stop the other. */
async function both<R extends { errors: { subscriptionId: string; error: string }[] }>(empty: () => R, run: (env: Env) => Promise<R | null>): Promise<R | null> {
  const results = await Promise.all(
    ENVS.map((env) =>
      run(env).catch((e: Error): R => {
        const r = empty();
        r.errors.push({ subscriptionId: `(${env})`, error: e.message });
        return r;
      }),
    ),
  );
  const ran = results.filter((r) => r !== null);
  if (ran.length === 0) return null;
  const total = empty() as Record<string, unknown>;
  for (const r of ran) {
    for (const [k, v] of Object.entries(r)) total[k] = Array.isArray(v) ? [...(total[k] as unknown[]), ...v] : (total[k] as number) + (v as number);
  }
  return total as R;
}

/** One settlement pass over every environment. Null if another worker is running them all. */
export const settlementTick = (db: Db, chains: Chains, settings: SettlementSettings) => both(emptyTickReport, (env) => settleOne(db, chains, settings, env));
export const reconcileTick = (db: Db, chains: Chains, settings?: SettlementSettings) => both(emptyReconcileReport, (env) => reconcileOne(db, chains, env, settings));
export const dispatchTick = (db: Db) => exclusive(db, "dispatch", () => dispatchWebhooks(db, { now: clock.now() }));

export type WorkerOptions = {
  settleEveryMs?: number;
  reconcileEveryMs?: number;
  dispatchEveryMs?: number;
  /** How often to check the pullers' SOL balances. Default 5 minutes. */
  alertEveryMs?: number;
  /** Operational alerts and the heartbeat (./alerts.ts). */
  alerts?: Alerts;
  log?: (msg: string, data?: unknown) => void;
  signal?: AbortSignal;
};

/**
 * A pass that got through but failed for most of what it tried did not work:
 * the RPC endpoint is down, or something is broken for everyone.
 */
function assertWorked(errors: { subscriptionId: string; error: string }[], tried: number) {
  if (errors.length * 2 <= tried || errors.length === 0) return;
  throw new Error(`${errors.length} of ${Math.max(tried, errors.length)} failed; first: ${errors[0]!.subscriptionId}: ${errors[0]!.error}`);
}

/** Resolves after `ms`, or at once when the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** Run until `signal` aborts. Each loop waits for its own previous run, so passes never overlap. */
export async function runWorker(db: Db, chains: Chains, settings: SettlementSettings, opts: WorkerOptions = {}) {
  const log = opts.log ?? ((m, d) => console.log(new Date().toISOString(), m, d === undefined ? "" : JSON.stringify(d)));
  const report = (name: string, r: object | null) => {
    if (r && hasNews(r)) log(name, r);
  };
  const loop = async (name: string, everyMs: number, fn: () => Promise<unknown>) => {
    while (!opts.signal?.aborted) {
      const started = Date.now();
      try {
        await fn();
        await opts.alerts?.loopResult(name, null);
        // Real money decides whether this worker counts as alive; without a live chain, the test loop does.
        if (name === `settle:${chains.live ? "live" : "test"}`) await opts.alerts?.heartbeat();
      } catch (e) {
        log(`${name} failed`, { error: (e as Error).message });
        await opts.alerts?.loopResult(name, e as Error);
      }
      await sleep(Math.max(everyMs - (Date.now() - started), 250), opts.signal);
    }
  };
  await Promise.all([
    ...ENVS.map((env) =>
      loop(`settle:${env}`, opts.settleEveryMs ?? 10_000, async () => {
        const r = await settleOne(db, chains, settings, env);
        report(`settle:${env}`, r);
        if (!r) return;
        await opts.alerts?.settlement(env, r);
        assertWorked(r.errors, r.attempted);
      }),
    ),
    ...ENVS.filter((env) => chains[env]).map((env) =>
      loop(`reconcile:${env}`, opts.reconcileEveryMs ?? 120_000, async () => {
        const r = await reconcileOne(db, chains, env, settings);
        report(`reconcile:${env}`, r);
        if (!r) return;
        await opts.alerts?.reconciliation(env, r);
        assertWorked(r.errors, r.checked);
      }),
    ),
    loop("dispatch", opts.dispatchEveryMs ?? 2_000, async () => report("dispatch", await dispatchTick(db))),
    ...(opts.alerts ? [loop("alerts", opts.alertEveryMs ?? 300_000, () => opts.alerts!.checkPullers(chains))] : []),
  ]);
}

/** Counts of work looked at, and conditions that hold until someone acts (they raise alerts). Neither is news. */
const QUIET = new Set(["subscriptions", "attempted", "checked", "missing", "stuck", "unconfirmed"]);

/** Log a pass only when it did something. */
function hasNews(r: object): boolean {
  return Object.entries(r).some(([k, v]) => !QUIET.has(k) && (Array.isArray(v) ? v.length > 0 : typeof v === "number" && v > 0));
}
