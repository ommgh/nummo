import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { agentPaymentsFromEnv } from "@usenummo/agents";
import { createDb, runMigrations } from "@usenummo/db";
import { chainsFromEnv, parseDuration, settingsFromEnv } from "@usenummo/settlement";
import { createApp } from "./app.ts";
import { captureConsole, createLogger } from "./logging.ts";

const log = createLogger();
const production = process.env.NODE_ENV === "production";
if (production) captureConsole(log);

// Checked together and first, so that a new deployment learns everything it is missing at once.
const missing = Object.entries({
  BETTER_AUTH_SECRET: "It signs dashboard sessions. Make one with `openssl rand -base64 32` and keep it: changing it signs everyone out.",
  NUMMO_PUBLIC_URL: "The address people reach this API at, such as https://billing.example.com: checkout links start with it, and it is written on-chain with each plan.",
}).filter(([name]) => production && !process.env[name]?.trim());
for (const [name, why] of missing) log.error(`${name} is required in production and is not set. ${why}`);
if (missing.length) process.exit(1);
const drainMs = parseDuration(process.env.NUMMO_SHUTDOWN_TIMEOUT ?? "25s");

const { db, close } = createDb();
if (process.env.MIGRATE_ON_START !== "0") await runMigrations(db);
const chains = await chainsFromEnv();
const settings = settingsFromEnv();
const agents = await agentPaymentsFromEnv(db);
const port = Number(process.env.PORT ?? 8787);
const server = serve({ fetch: createApp(db, { chains, settings, agents, log }).fetch, port }, (info) => {
  log.info(`nummo API listening on http://localhost:${info.port}`);
  for (const [env, chain] of Object.entries(chains)) {
    log.info(`${env}: settling on ${chain.network} in ${chain.mint}, puller ${chain.pullerAddress}${agents.enabled(env as "test") ? "; agent payments (x402, MPP) on" : ""}`);
  }
  if (Object.keys(chains).length === 0) log.info("settlement off: set NUMMO_TEST_PULLER_KEY to enable checkout on devnet");
}) as Server;

/**
 * On SIGTERM (a deploy, `docker stop`) or Ctrl-C: refuse new connections, let
 * the requests in progress finish, then close the database pool. A request may
 * be waiting for a payment to confirm, so they get a while, and no longer: the
 * platform kills the process if it takes its time. A second signal ends it now.
 */
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) process.exit(1);
  stopping = true;
  log.info(`${signal}: finishing the requests in progress`);
  const closed = new Promise<boolean>((done) => server.close(() => done(true)));
  // A kept-alive connection goes idle once its last request is answered, and would hold the server open.
  const idle = setInterval(() => server.closeIdleConnections(), 100);
  const finished = await Promise.race([closed, new Promise<boolean>((done) => setTimeout(done, drainMs, false))]);
  clearInterval(idle);
  if (finished) await close();
  else log.error(`some requests had not finished after ${drainMs / 1000}s; they were cut off`);
  log.info("stopped");
  process.exit(finished ? 0 : 1);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown(signal));
