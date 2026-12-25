import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ensureDatabase } from "../src/client.ts";

const run = promisify(execFile);
const base = new URL(process.env.DATABASE_URL!);
const name = `${base.pathname.slice(1)}_migrate`;
const url = Object.assign(new URL(base), { pathname: `/${name}` }).toString();
const script = fileURLToPath(new URL("../src/migrate.ts", import.meta.url));

async function drop() {
  const admin = new pg.Client({ connectionString: Object.assign(new URL(base), { pathname: "/postgres" }).toString() });
  await admin.connect();
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.end();
}

beforeAll(async () => {
  await drop();
  await ensureDatabase(url);
});
afterAll(drop);

test("three processes migrating an empty database at once all succeed, and each migration runs once", async () => {
  const env = { ...process.env, DATABASE_URL: url };
  const runs = await Promise.all([1, 2, 3].map(() => run(process.execPath, [script], { env })));
  for (const r of runs) expect(r.stdout).toContain("migrations applied");

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const applied = await client.query<{ hash: string }>("select hash from drizzle.__drizzle_migrations");
  // pg_locks covers the whole server: count this database's only.
  const locks = await client.query("select 1 from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())");
  await client.end();
  expect(applied.rowCount).toBeGreaterThan(0);
  expect(new Set(applied.rows.map((r) => r.hash)).size).toBe(applied.rowCount);
  expect(locks.rowCount).toBe(0);
});
