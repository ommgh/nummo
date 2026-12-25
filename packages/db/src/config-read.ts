/**
 * Reading the pricing config back as the document PUT /v1/config accepts, so a
 * caller without the merchant's nummo.config.ts can change one thing and apply
 * the rest unchanged.
 */

import { and, asc, eq, isNull } from "drizzle-orm";
import type { ConfigDoc, FeatureDoc, PlanDoc } from "@usenummo/config";
import { formatQty, qty } from "@usenummo/core";
import { loadEnvSettings } from "./billing.ts";
import type { Db, Scope } from "./client.ts";
import { creditRates, features, planVersions } from "./schema.ts";

/**
 * The live features, the newest version of each plan (and the default plan's
 * version, if it is older), and the top-up, pay-per-use and model prices.
 * Older versions stay in force for the customers on them whether or not a
 * document lists them. A plan using an archived feature is left out, because a
 * document naming that feature would be refused.
 */
export async function getConfig(db: Db, scope: Scope): Promise<ConfigDoc> {
  const [fs, rates, pvs, settings] = await Promise.all([
    db
      .select()
      .from(features)
      .where(and(eq(features.orgId, scope.orgId), eq(features.env, scope.env), isNull(features.archivedAt)))
      .orderBy(asc(features.id)),
    db.select().from(creditRates).where(and(eq(creditRates.orgId, scope.orgId), eq(creditRates.env, scope.env))),
    db
      .select()
      .from(planVersions)
      .where(and(eq(planVersions.orgId, scope.orgId), eq(planVersions.env, scope.env)))
      .orderBy(asc(planVersions.planId), asc(planVersions.version)),
    loadEnvSettings(db, scope),
  ]);
  const newest = new Map(pvs.map((pv) => [pv.planId, pv.version]));
  const live = new Set(fs.map((f) => f.id));
  return {
    mint: "USDC",
    payTo: settings.payTo,
    features: fs.map((f): FeatureDoc => {
      const base = { id: f.id, ...(f.name === null ? {} : { name: f.name }) };
      if (f.type === "boolean") return { ...base, type: "boolean" };
      if (f.type === "metered") return { ...base, type: "metered", consumable: f.consumable };
      return {
        ...base,
        type: "credit_system",
        rates: rates.filter((r) => r.creditFeatureId === f.id).map((r) => ({ feature: r.meteredFeatureId, credits: formatQty(qty(r.creditsPerUnit)) })),
      };
    }),
    plans: pvs
      .filter((pv) => pv.isDefault || newest.get(pv.planId) === pv.version)
      // The column, not the document: a later push may have moved the default to another plan.
      .map((pv): PlanDoc => ({ ...(pv.document as PlanDoc), default: pv.isDefault }))
      .filter((p) => p.items.every((i) => live.has(i.feature))),
    topUps: settings.topUps,
    payPerUse: settings.payPerUse,
    models: settings.models,
    discounts: settings.discounts,
  };
}
