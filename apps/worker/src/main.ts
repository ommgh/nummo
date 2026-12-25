// The settlement worker, reconciler and webhook dispatcher in one process (doc 02, components),
// plus the pass that finishes agent payments a crash or timeout left open.
// SIGINT or SIGTERM lets the passes that are running finish, then exits.
// Needs DATABASE_URL and, per environment it settles, NUMMO_TEST_PULLER_KEY / NUMMO_LIVE_PULLER_KEY.
import { setTimeout as delay } from "node:timers/promises";
import { agentPaymentsFromEnv } from "@usenummo/agents";
import { createDb, runMigrations } from "@usenummo/db";
import { Alerts, alertSettingsFromEnv, chainsFromEnv, parseDuration, runWorker, settingsFromEnv } from "@usenummo/settlement";

const { db, close } = createDb();
if (process.env.MIGRATE_ON_START !== "0") await runMigrations(db);
const chains = await chainsFromEnv();
const settings = settingsFromEnv();
if (Object.keys(chains).length === 0) console.log("no chain configured: only webhooks will be delivered (set NUMMO_TEST_PULLER_KEY)");
for (const [env, chain] of Object.entries(chains)) console.log(`${env}: settling on ${chain.network} in ${chain.mint}, puller ${chain.pullerAddress}`);

const alertSettings = alertSettingsFromEnv();
const alerts = new Alerts({ settings: alertSettings });
console.log(`alerts: ${alertSettings.webhookUrl ? `sent to ${new URL(alertSettings.webhookUrl).hostname}` : "logged only (set NUMMO_ALERT_WEBHOOK_URL)"}; heartbeat ${alertSettings.heartbeatUrl ? "on" : "off (set NUMMO_HEARTBEAT_URL)"}`);

const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => stop.abort());

/**
 * Agent payments are settled by the API, so an API that dies between sending a
 * payment and recording it leaves a buyer who paid and got nothing. Each open
 * payment is leased while it is worked on, so several workers may run this.
 */
async function finishAgentPayments(everyMs: number) {
  const agents = await agentPaymentsFromEnv(db);
  if (!agents.enabled("test") && !agents.enabled("live")) return;
  while (!stop.signal.aborted) {
    try {
      const r = await agents.reconcile();
      if (r.recorded || r.failed) console.log(new Date().toISOString(), "agent-payments", JSON.stringify(r));
      await alerts.loopResult("agent-payments", null);
    } catch (e) {
      console.error(new Date().toISOString(), "agent-payments failed", (e as Error).message);
      await alerts.loopResult("agent-payments", e as Error);
    }
    await delay(everyMs, undefined, { signal: stop.signal }).catch(() => {});
  }
}

const agentPayments = finishAgentPayments(parseDuration(process.env.NUMMO_AGENT_RECONCILE_EVERY ?? "1m"));
await runWorker(db, chains, settings, {
  settleEveryMs: parseDuration(process.env.NUMMO_SETTLE_EVERY ?? "10s"),
  reconcileEveryMs: parseDuration(process.env.NUMMO_RECONCILE_EVERY ?? "2m"),
  dispatchEveryMs: parseDuration(process.env.NUMMO_DISPATCH_EVERY ?? "2s"),
  alertEveryMs: parseDuration(process.env.NUMMO_ALERT_EVERY ?? "5m"),
  alerts,
  signal: stop.signal,
});
await agentPayments;
await close();
