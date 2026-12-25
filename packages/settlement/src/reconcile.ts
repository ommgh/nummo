/**
 * Reconciliation by polling (doc 03, "Reconciliation"). Customers can act
 * on-chain without us: cancel from another interface, close their authority,
 * or revoke the record. Polling the records is the source of truth for the
 * first version; program events are a later optimisation.
 *
 * `reconcileAll` corrects our records. `verify` only reports differences, for
 * `GET /v1/verify` and `nummo verify`.
 */

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { formatBaseUnits, HOUR_MS } from "@usenummo/core";
import { cancellationEnd, type Db, type Env, schema, type Scope } from "@usenummo/db";
import type { Chain, OnchainAuthority, OnchainSubscription } from "@usenummo/solana";
import type { Chains } from "./chains.ts";
import { DEFAULT_CONCURRENCY, eachLimit } from "./concurrency.ts";
import type { SettlementSettings } from "./settings.ts";
import { applyOnchainState, goneReason, settleableSubscriptions } from "./settle.ts";

const { planVersions, settlementAttempts, subscriptions } = schema;

export type ReconcileReport = {
  checked: number;
  changed: number;
  errors: { subscriptionId: string; error: string }[];
  /** Subscriptions whose on-chain record (or its authority) reads as gone, waiting for more reads to agree. */
  missing: number;
  /** Environments where so many vanished in one pass that the RPC endpoint is the likelier cause. Nothing was ended there. */
  vanished: { env: Env; missing: number; checked: number }[];
};

export const emptyReconcileReport = (): ReconcileReport => ({ checked: 0, changed: 0, errors: [], missing: 0, vanished: [] });

/** Reconcile every environment that has a chain. A failure in one does not stop the other. */
export async function reconcileAll(db: Db, chains: Chains, settings: Pick<SettlementSettings, "concurrency" | "massMissingLimit"> = {}): Promise<ReconcileReport> {
  const report = emptyReconcileReport();
  for (const env of ["test", "live"] as const) {
    const chain = chains[env];
    if (!chain) continue;
    try {
      const r = await reconcileEnv(db, chain, env, settings);
      report.checked += r.checked;
      report.changed += r.changed;
      report.missing += r.missing;
      report.errors.push(...r.errors);
      report.vanished.push(...r.vanished);
    } catch (e) {
      report.errors.push({ subscriptionId: `(${env})`, error: (e as Error).message });
    }
  }
  return report;
}

/** Accounts per read: what `getMultipleAccounts` takes, and few enough that what was read is still fresh when applied. */
const BATCH = 100;

export async function reconcileEnv(
  db: Db,
  chain: Chain,
  env: Env,
  settings: Pick<SettlementSettings, "concurrency" | "massMissingLimit"> = {},
): Promise<ReconcileReport> {
  const report = emptyReconcileReport();
  const limit = settings.concurrency ?? DEFAULT_CONCURRENCY;
  const subs = (await settleableSubscriptions(db, env)).map((r) => r.sub);
  const missing: typeof subs = [];
  report.checked = subs.length;

  const apply = async (sub: (typeof subs)[number], onchain: OnchainSubscription | null, authority: OnchainAuthority | null, countMissing: boolean) => {
    try {
      const after = await applyOnchainState(db, sub, onchain, authority, { countMissing });
      if (!after || after.status !== sub.status || after.cancelAt?.getTime() !== sub.cancelAt?.getTime()) report.changed++;
    } catch (e) {
      report.errors.push({ subscriptionId: sub.id, error: (e as Error).message });
    }
  };

  for (let i = 0; i < subs.length; i += BATCH) {
    const batch = subs.slice(i, i + BATCH);
    let records: (OnchainSubscription | null)[];
    let authorities: (OnchainAuthority | null)[];
    try {
      records = await chain.getSubscriptions(batch.map((s) => s.subscriptionPda!));
      authorities = await chain.getAuthorities(batch.map((s) => s.wallet!));
    } catch (e) {
      for (const s of batch) report.errors.push({ subscriptionId: s.id, error: (e as Error).message });
      continue;
    }
    await eachLimit([...batch.keys()], limit, async (k) => {
      if (goneReason(records[k]!, authorities[k]!)) missing.push(batch[k]!);
      else await apply(batch[k]!, records[k]!, authorities[k]!, false);
    });
  }

  // One customer closing their record is ordinary. Many at once is an RPC endpoint on the wrong
  // cluster or badly behind: end nobody, and let the operator look.
  report.missing = missing.length;
  if (missing.length > (settings.massMissingLimit ?? Math.max(2, Math.floor(subs.length / 10)))) {
    report.vanished.push({ env, missing: missing.length, checked: subs.length });
    return report;
  }
  await eachLimit(missing, limit, async (sub) => {
    try {
      const onchain = await chain.getSubscription(sub.subscriptionPda!);
      await apply(sub, onchain, await chain.getAuthority(sub.wallet!), true);
    } catch (e) {
      report.errors.push({ subscriptionId: sub.id, error: (e as Error).message });
    }
  });
  return report;
}

export type Difference = {
  /** `drift` means our records and the chain disagree. `notice` is worth knowing but expected. */
  severity: "drift" | "notice";
  kind: string;
  subject: string;
  message: string;
};

export type VerifyReport = {
  env: Env;
  network: string;
  checkedAt: string;
  plans: number;
  subscriptions: number;
  ok: boolean;
  differences: Difference[];
};

/** Compare our records with the chain, like Autumn's verify does for Stripe. Read-only. */
export async function verify(db: Db, chain: Chain, scope: Scope, now = new Date()): Promise<VerifyReport> {
  const diffs: Difference[] = [];
  const add = (severity: Difference["severity"], kind: string, subject: string, message: string) => diffs.push({ severity, kind, subject, message });

  // Plans
  const versions = await db
    .select()
    .from(planVersions)
    .where(and(eq(planVersions.orgId, scope.orgId), eq(planVersions.env, scope.env), isNotNull(planVersions.ceilingAmount)));
  for (const pv of versions) {
    const subject = `plan ${pv.planId}@${pv.version}`;
    if (!pv.onchainPlanPda) {
      add("notice", "plan_unpublished", subject, "paid plan version has no on-chain plan yet; run `nummo plans publish`");
      continue;
    }
    const p = await chain.getPlan(pv.onchainPlanPda);
    if (!p) {
      add("drift", "plan_missing", subject, `on-chain plan ${pv.onchainPlanPda} does not exist`);
      continue;
    }
    if (p.amount !== pv.ceilingAmount) add("drift", "plan_amount", subject, `ceiling is ${formatBaseUnits(pv.ceilingAmount!)} here, ${formatBaseUnits(p.amount)} on-chain`);
    if (p.periodHours !== pv.periodHours) add("drift", "plan_period", subject, `period is ${pv.periodHours}h here, ${p.periodHours}h on-chain`);
    if (p.mint !== chain.mint) add("drift", "plan_mint", subject, `on-chain plan charges ${p.mint}, this deployment settles in ${chain.mint}`);
    if (p.owner !== chain.pullerAddress && !p.pullers.includes(chain.pullerAddress)) {
      add("drift", "puller_not_listed", subject, `the puller ${chain.pullerAddress} is not on the plan's puller list, so pulls will fail`);
    }
    if (p.status === "sunset") add("notice", "plan_sunset", subject, "the on-chain plan is sunset; existing subscribers can still be charged");
    if (p.endTs !== 0n && BigInt(Math.floor(now.getTime() / 1000)) > p.endTs) add("drift", "plan_ended", subject, "the on-chain plan has passed its end time");
  }

  // Live paid subscriptions
  const subs = await db
    .select({ sub: subscriptions, pv: planVersions })
    .from(subscriptions)
    .innerJoin(planVersions, eq(planVersions.id, subscriptions.planVersionId))
    .where(
      and(
        eq(subscriptions.orgId, scope.orgId),
        eq(subscriptions.env, scope.env),
        inArray(subscriptions.status, ["active", "past_due", "canceling"]),
        isNotNull(subscriptions.subscriptionPda),
      ),
    );
  for (const { sub, pv } of subs) {
    const subject = `subscription ${sub.id} (customer ${sub.customerId})`;
    const s = await chain.getSubscription(sub.subscriptionPda!);
    if (!s) {
      add("drift", "subscription_missing", subject, `on-chain record ${sub.subscriptionPda} is gone (revoked); we still have it ${sub.status}`);
      continue;
    }
    const auth = await chain.getAuthority(sub.wallet!);
    if (!auth || auth.initId !== s.initId) add("drift", "authority_closed", subject, "the wallet's subscription authority was closed or re-created; pulls will fail");
    if (s.subscriber !== sub.wallet) add("drift", "wallet", subject, `wallet is ${sub.wallet} here, ${s.subscriber} on-chain`);
    if (s.amount !== pv.ceilingAmount || s.periodHours !== pv.periodHours) add("drift", "terms", subject, "the signed terms differ from the plan version");

    const ourCancel = sub.cancelAt?.getTime() ?? null;
    // A cancelled trial ends here before its on-chain period does.
    const theirCancel = s.expiresAt ? cancellationEnd(sub, s.expiresAt).getTime() : null;
    if (ourCancel !== theirCancel) {
      add(
        "drift",
        "cancellation",
        subject,
        `cancellation is ${sub.cancelAt?.toISOString() ?? "none"} here, ${theirCancel === null ? "none" : new Date(theirCancel).toISOString()} on-chain`,
      );
    }

    const len = s.periodHours * HOUR_MS;
    const offset = s.currentPeriodStart.getTime() - sub.periodAnchor.getTime();
    if (offset < 0 || offset % len !== 0) {
      add("drift", "period_anchor", subject, `our periods start from ${sub.periodAnchor.toISOString()}, the chain's current period from ${s.currentPeriodStart.toISOString()}`);
    }

    // What we collected in the chain's current period must equal what the chain counted.
    const [ours] = await db
      .select({ v: sql<string>`coalesce(sum(${settlementAttempts.amount}), 0)::text` })
      .from(settlementAttempts)
      .where(
        and(
          eq(settlementAttempts.subscriptionId, sub.id),
          eq(settlementAttempts.status, "confirmed"),
          eq(settlementAttempts.onchainPeriodStart, s.currentPeriodStart),
        ),
      );
    const collected = BigInt(ours!.v);
    if (collected !== s.amountPulledInPeriod) {
      add(
        "drift",
        "amount_pulled",
        subject,
        `we recorded ${formatBaseUnits(collected)} collected in the period from ${s.currentPeriodStart.toISOString()}, the chain counts ${formatBaseUnits(s.amountPulledInPeriod)}`,
      );
    }

    const [inflight] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(settlementAttempts)
      .where(and(eq(settlementAttempts.subscriptionId, sub.id), eq(settlementAttempts.status, "pending")));
    if (inflight!.n > 0) add("notice", "in_flight", subject, `${inflight!.n} transaction(s) awaiting confirmation`);
  }

  // Ended here but still open on-chain: we stop pulling; the customer may revoke it (doc 03, plan changes).
  const ended = await db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.orgId, scope.orgId),
        eq(subscriptions.env, scope.env),
        eq(subscriptions.status, "ended"),
        isNotNull(subscriptions.subscriptionPda),
        sql`${subscriptions.endedAt} > ${new Date(now.getTime() - 30 * 24 * HOUR_MS)}`,
      ),
    );
  const live = new Set(subs.map(({ sub }) => sub.subscriptionPda));
  for (const sub of ended) {
    if (live.has(sub.subscriptionPda)) continue; // the wallet subscribed again; this record is the new subscription's
    const s = await chain.getSubscription(sub.subscriptionPda!);
    if (s && (s.expiresAt === null || s.expiresAt > now)) {
      add("notice", "onchain_still_open", `subscription ${sub.id} (customer ${sub.customerId})`, `ended here (${sub.endedReason}); the on-chain record is still open and will not be pulled`);
    }
  }

  return {
    env: scope.env,
    network: chain.network,
    checkedAt: now.toISOString(),
    plans: versions.length,
    subscriptions: subs.length,
    ok: !diffs.some((d) => d.severity === "drift"),
    differences: diffs,
  };
}
