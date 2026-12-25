/**
 * `nummo webhooks listen`: forwards webhook events to a server nummo cannot
 * reach, such as localhost. It polls GET /v1/webhook/events and POSTs each new
 * event the way the dispatcher does (packages/settlement/src/webhooks.ts), with
 * the same body and signature, so a receiver cannot tell the difference. An
 * event the receiver refuses is reported and not sent again.
 */

import { createHmac, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Nummo } from "@usenummo/sdk";

type Event = { id: string; type: string; createdAt: string };

/**
 * Ids are given out before their transactions commit, so an event can appear
 * after one with a higher id. Each poll looks back this far, and `seen` drops repeats.
 */
const LOOK_BACK = 50n;

export async function listen(nummo: Nummo, opts: { apiUrl: string; key: string; forward: string; secret?: string; everyMs?: number; signal?: AbortSignal }) {
  const target = new URL(opts.forward);
  const poll = async (query: string) => {
    const res = await fetch(`${opts.apiUrl}/v1/webhook/events?${query}`, { headers: { authorization: `Bearer ${opts.key}` }, signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => null)) as { events?: Event[]; error?: { message: string } } | null;
    if (!res.ok || !json?.events) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
    return json.events;
  };
  const number = (e: Event) => BigInt(e.id.slice("evt_".length));

  // A registered endpoint's secret is the one the receiver may already have.
  const secret = opts.secret ?? (await nummo.webhooks.get()).endpoint?.secret ?? `whsec_${randomBytes(24).toString("base64url")}`;
  const [newest] = await poll("limit=1");
  const start = newest ? number(newest) : 0n;
  let last = start;
  const seen = new Set<string>();
  console.log(`Forwarding new events to ${target}\nNUMMO_WEBHOOK_SECRET=${secret}\n`);

  while (!opts.signal?.aborted) {
    try {
      const after = last - LOOK_BACK > start ? last - LOOK_BACK : start;
      for (const e of await poll(`after=${after}&limit=500`)) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
        if (number(e) > last) last = number(e);
        console.log(`${e.createdAt}  ${e.type.padEnd(30)} ${e.id}  ${await deliver(target, e, secret)}`);
      }
    } catch (err) {
      console.error(`could not read events: ${(err as Error).message}; trying again`);
    }
    await sleep(opts.everyMs ?? 2_000, undefined, { signal: opts.signal }).catch(() => {});
  }
}

async function deliver(target: URL, event: Event, secret: string): Promise<string> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Nummo-Signature": `t=${t},v1=${v1}`, "user-agent": "nummo-webhooks/0" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    return String(res.status);
  } catch (err) {
    return `failed: ${(err as Error).message}`;
  }
}
