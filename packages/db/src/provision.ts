/**
 * Organizations made by a coding agent, with no account behind them, and how a
 * person takes one over.
 *
 * Provisioning creates the org and a test key. Until someone claims it, the
 * marker `agent-org:<orgId>` stays in kv_store and createApiKey refuses a live
 * key. Two kinds of token lead to a claim, both stored only as hashes under
 * `agent-claim:<hash>`:
 *
 * - the claim token returned once by provisioning, which does not expire;
 * - the token in a claim link, minted on request and good for a day, so a link
 *   left in a chat log stops working.
 *
 * A claim removes the marker, and every token needs the marker, so the first
 * claim ends them all.
 */

import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { addOrgOwner, createApiKey, createOrg, hashKey } from "./auth.ts";
import type { Db, DbOrTx } from "./client.ts";
import { NummoError } from "./errors.ts";
import { kv } from "./kv.ts";
import { authMembers, orgs } from "./schema.ts";

export const CLAIM_LINK_TTL_MS = 24 * 3_600_000;

const markerKey = (orgId: string) => `agent-org:${orgId}`;
const tokenKey = (token: string) => `agent-claim:${hashKey(token)}`;
const newToken = () => `nummo_claim_${randomBytes(24).toString("base64url")}`;

/** Create an org with a test key and a claim token. The key and the token are returned once and never stored. */
export async function provisionOrg(db: Db, name: string) {
  return db.transaction(async (tx) => {
    const orgId = await createOrg(tx, name);
    const { key } = await createApiKey(tx, orgId, "test");
    const claimToken = newToken();
    await kv.put(tx, markerKey(orgId), new Date().toISOString());
    await kv.put(tx, tokenKey(claimToken), orgId);
    return { orgId, name, key, claimToken };
  });
}

async function hasMember(db: DbOrTx, orgId: string) {
  const [m] = await db.select({ id: authMembers.id }).from(authMembers).where(eq(authMembers.organizationId, orgId)).limit(1);
  return m !== undefined;
}

/** Made by an agent, and nobody owns it yet. An operator can also give it an owner with `bootstrap --owner`. */
export async function isUnclaimed(db: DbOrTx, orgId: string): Promise<boolean> {
  return (await kv.get(db, markerKey(orgId))) !== null && !(await hasMember(db, orgId));
}

/** The unclaimed org a token stands for. */
async function resolveClaim(db: DbOrTx, token: string, now = new Date()) {
  const orgId = await kv.getLive(db, tokenKey(token), now);
  if (!orgId) throw new NummoError("claim_not_found", "this claim link has expired or was already used; ask your agent for a new one");
  if (!(await isUnclaimed(db, orgId))) throw new NummoError("already_claimed", "this organization already has an owner");
  const [org] = await db.select().from(orgs).where(eq(orgs.id, orgId));
  if (!org) throw new NummoError("claim_not_found", "this organization no longer exists");
  return org;
}

/** What a claim would hand over, for the page that asks the person to confirm. */
export async function previewClaim(db: Db, token: string) {
  const org = await resolveClaim(db, token);
  return { orgId: org.id, name: org.name, createdAt: org.createdAt.toISOString() };
}

/** Mint a claim link's token, for a caller holding the org's key (`orgId`) or its claim token. */
export async function createClaimLink(db: Db, by: { orgId: string } | { claimToken: string }, now = new Date()) {
  const orgId = "orgId" in by ? by.orgId : (await resolveClaim(db, by.claimToken, now)).id;
  if (!(await isUnclaimed(db, orgId))) throw new NummoError("already_claimed", "this organization already has an owner");
  const token = newToken();
  const expiresAt = new Date(now.getTime() + CLAIM_LINK_TTL_MS);
  await kv.put(db, tokenKey(token), orgId, expiresAt);
  return { orgId, token, expiresAt: expiresAt.toISOString() };
}

/** Make a signed-in user the owner. Of several people racing with links to one org, only the first succeeds. */
export async function claimOrg(db: Db, token: string, email: string) {
  return db.transaction(async (tx) => {
    const { id: orgId } = await resolveClaim(tx, token);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${markerKey(orgId)}))`);
    // Again, now that no other claim of this org can be in flight.
    const org = await resolveClaim(tx, token);
    if (!(await addOrgOwner(tx, orgId, email))) throw new NummoError("unauthorized", "sign in first");
    await kv.delete(tx, tokenKey(token));
    await kv.delete(tx, markerKey(orgId));
    return { orgId, name: org.name };
  });
}
