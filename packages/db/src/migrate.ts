import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { createDb, type Db } from "./client.ts";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

/** "nummo" and "migr" in ASCII: the advisory lock every process takes before migrating. */
const MIGRATION_LOCK = [0x6e756d6d, 0x6d696772] as const;

/**
 * Apply pending migrations. Every replica of the API and the worker does this on
 * start, so one at a time: the others wait for the lock, then find nothing left
 * to do. Without it, two of them run the same DDL and one fails to start.
 *
 * The lock belongs to a session, so it and the migrations share one connection;
 * Postgres drops it if the process dies. (A pooler in transaction mode, such as
 * PgBouncer's, breaks session locks: migrate over a direct connection.)
 */
export async function runMigrations(db: Db) {
  const client = await (db as unknown as { $client: Pool }).$client.connect();
  let failure: Error | undefined;
  try {
    await client.query("select pg_advisory_lock($1, $2)", [...MIGRATION_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
    await client.query("select pg_advisory_unlock($1, $2)", [...MIGRATION_LOCK]);
  } catch (e) {
    failure = e as Error;
    throw e;
  } finally {
    // After a failure the connection is closed instead of reused, which also releases the lock.
    client.release(failure);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { db, close } = createDb();
  await runMigrations(db);
  await close();
  console.log("migrations applied");
}
