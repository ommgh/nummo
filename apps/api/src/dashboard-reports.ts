/**
 * Figures only the dashboard needs: what agents bought and spent, the trial and
 * discount of a customer's subscriptions, and how far a new organization has
 * got with its setup. Read-only, scoped to one org and
 * environment. Plain SQL, because each is an aggregate over several tables.
 */

import { type Db, describeDiscount, type DiscountTerms, firstCharge, listUnresolvedIntents, loadEnvSettings, periodIndex, type PlanVersionRow, type Scope } from "@usenummo/db";

const DAY = 86_400_000;

async function rows<T>(db: Db, text: string, params: unknown[]): Promise<T[]> {
  const { $client } = db as unknown as { $client: { query(text: string, params: unknown[]): Promise<{ rows: T[] }> } };
  return (await $client.query(text, params)).rows;
}

/** A sum of payments in base units as a USDC decimal string, exactly. */
const paid = (filter = "") => `trim_scale(coalesce(sum(p.amount) ${filter}, 0) * 0.000001)::text`;
const PACK = `filter (where i.kind = 'topup')`;
const REQUEST = `filter (where i.kind = 'pay_per_use')`;

/** Payments agents made on a request, over x402 or MPP, that still stand. $1 org, $2 env, $3 since. */
const AGENT_PAYMENTS = `
  from payments p join invoices i on i.id = p.invoice_id
  where p.org_id = $1 and p.env = $2 and p.created_at > $3 and p.protocol is not null and p.status <> 'reverted'`;

/** What agents bought and spent in the last 30 days, and their payments still open. */
export async function agentReport(db: Db, scope: Scope, now = new Date()) {
  const params = [scope.orgId, scope.env, new Date(now.getTime() - 30 * DAY)];
  const [[totals], protocols, wallets, sold, spent, unresolved, { topUps, payPerUse }] = await Promise.all([
    rows<{ packs: number; packAmount: string; requests: number; requestAmount: string; wallets: number }>(
      db,
      `select count(*) ${PACK}::int as packs, ${paid(PACK)} as "packAmount",
         count(*) ${REQUEST}::int as requests, ${paid(REQUEST)} as "requestAmount",
         count(distinct p.wallet)::int as wallets
       ${AGENT_PAYMENTS}`,
      params,
    ),
    rows<{ protocol: "x402" | "mpp"; count: number; amount: string }>(
      db,
      `select p.protocol, count(*)::int as count, ${paid()} as amount ${AGENT_PAYMENTS} group by 1 order by 1 desc`,
      params,
    ),
    rows<{ wallet: string; customerId: string; packs: number; requests: number; amount: string; lastAt: Date }>(
      db,
      `select p.wallet, (array_agg(p.customer_id order by p.created_at desc))[1] as "customerId",
         count(*) ${PACK}::int as packs, count(*) ${REQUEST}::int as requests, ${paid()} as amount, max(p.created_at) as "lastAt"
       ${AGENT_PAYMENTS} and p.wallet is not null
       group by p.wallet order by sum(p.amount) desc, p.wallet limit 10`,
      params,
    ),
    rows<{ featureId: string; quantity: string }>(
      db,
      `select l.feature_id as "featureId", trim_scale(sum(l.quantity))::text as quantity
       from invoice_lines l join (select p.invoice_id ${AGENT_PAYMENTS} and i.kind = 'topup') b on b.invoice_id = l.invoice_id
       where l.feature_id is not null group by 1 order by sum(l.quantity) desc`,
      params,
    ),
    // What wallets without an account drew from the balances they bought. A request paid on the spot draws nothing.
    rows<{ featureId: string; quantity: string; calls: number }>(
      db,
      `select d->>'featureId' as "featureId", trim_scale(sum((d->>'amount')::numeric))::text as quantity, count(*)::int as calls
       from usage_events e cross join lateral jsonb_array_elements(e.result->'deducted') d
       where e.org_id = $1 and e.env = $2 and e.occurred_at > $3 and e.customer_id like 'wallet:%'
       group by 1 order by count(*) desc`,
      params,
    ),
    listUnresolvedIntents(db, scope),
    loadEnvSettings(db, scope),
  ]);
  return {
    ...totals!,
    protocols,
    topWallets: wallets.map((w) => ({ ...w, lastAt: w.lastAt.toISOString() })),
    sold,
    spent,
    unresolved,
    /** What the pricing config offers agents, for the set-up snippet. */
    forSale: { topUps: topUps.map((t) => t.feature), payPerUse: payPerUse.map((p) => p.feature) },
  };
}

export type SubscriptionTerms = {
  id: string;
  autopay: boolean;
  /** `firstCharge` is null when it was cancelled, so there will be none. `converted`: that charge is paid or was tried. */
  trial: { endsAt: string; running: boolean; converted: boolean; firstCharge: string | null } | null;
  /** `periodsLeft` counts the current period; 0 when it has run out, null when it lasts forever. */
  discount: { label: string; periodsLeft: number | null; endsAt: string | null } | null;
};

/** What a customer's subscriptions started with: autopay, a trial, a discount code. */
export async function subscriptionTerms(db: Db, scope: Scope, customerId: string, now = new Date()): Promise<SubscriptionTerms[]> {
  type Row = {
    id: string;
    autopay: boolean;
    periodAnchor: Date;
    periodHours: number | null;
    baseAmount: string;
    trialEndsAt: Date | null;
    trialConvertedAt: Date | null;
    stopped: boolean;
    terms: DiscountTerms | null;
  };
  const subs = await rows<Row>(
    db,
    `select s.id, coalesce(jsonb_typeof(v.document->'autopay') = 'object', false) as autopay,
       s.period_anchor as "periodAnchor", v.period_hours as "periodHours", v.base_amount::text as "baseAmount",
       s.trial_ends_at as "trialEndsAt", s.trial_converted_at as "trialConvertedAt",
       (s.cancel_at is not null or s.ended_at is not null) as stopped, d.terms
     from subscriptions s
     join plan_versions v on v.id = s.plan_version_id
     left join discount_redemptions d on d.subscription_id = s.id and d.status in ('redeemed', 'carried')
     where s.org_id = $1 and s.env = $2 and s.customer_id = $3`,
    [scope.orgId, scope.env, customerId],
  );
  return subs.map((s) => {
    const { periodAnchor, periodHours, trialEndsAt, terms } = s;
    const converted = s.trialConvertedAt !== null;
    // The two columns firstCharge reads.
    const price = { baseAmount: BigInt(s.baseAmount), periodHours } as PlanVersionRow;
    const lasts = terms && terms.periods !== "forever" ? terms.periods : null;
    return {
      id: s.id,
      autopay: s.autopay,
      trial: trialEndsAt && {
        endsAt: trialEndsAt.toISOString(),
        running: !s.stopped && now < trialEndsAt,
        converted,
        firstCharge: s.stopped && !converted ? null : firstCharge({ trialEndsAt, periodAnchor }, price, terms).amount,
      },
      discount:
        terms && periodHours
          ? {
              label: describeDiscount(terms),
              periodsLeft: lasts === null ? null : Math.max(0, lasts - periodIndex({ periodAnchor }, periodHours, now)),
              endsAt: lasts === null ? null : new Date(periodAnchor.getTime() + lasts * periodHours * 3_600_000).toISOString(),
            }
          : null,
    };
  });
}

export type SetupState = { key: boolean; config: boolean; plan: boolean; customer: boolean; payment: boolean; webhook: boolean };

/**
 * The first-run checklist. `plan` also counts as done when no plan is paid and
 * `payTo` is set: a merchant selling only credits or requests has nothing to
 * publish.
 */
export async function setupState(db: Db, scope: Scope): Promise<SetupState> {
  const has = (from: string, where = "true") => `exists (select 1 from ${from} where org_id = $1 and env = $2 and ${where})`;
  const [s] = await rows<SetupState>(
    db,
    `select ${has("api_keys", "revoked_at is null")} as key,
       ${has("features", "archived_at is null")} as config,
       ${has("plan_versions", "onchain_plan_pda is not null")}
         or (${has("env_settings", "pay_to is not null")} and not ${has("plan_versions", "ceiling_amount is not null")}) as plan,
       ${has("customers")} as customer,
       ${has("payments", "status <> 'reverted'")} as payment,
       ${has("webhook_endpoints", "disabled_at is null")} as webhook`,
    [scope.orgId, scope.env],
  );
  return s!;
}
