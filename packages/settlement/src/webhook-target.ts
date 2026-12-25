/**
 * Where webhooks may go. Anyone who can create an organization chooses a URL
 * that this server then calls from inside its own network, so in production an
 * endpoint must be https and resolve to a public address: not this machine, not
 * the private network, not a cloud metadata service.
 *
 * The check happens when the URL is set, for a clear error, and again on every
 * delivery, because a name can point elsewhere later. The delivery connects to
 * the very address it checked; resolving a second time would let the name
 * change in between.
 *
 * Outside production, or with NUMMO_WEBHOOK_ALLOW_PRIVATE=1 (self-hosting next
 * to the app), private addresses are allowed.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export type WebhookPolicy = { requireHttps: boolean; allowPrivate: boolean };

export function webhookPolicy(env: NodeJS.ProcessEnv = process.env): WebhookPolicy {
  const production = env.NODE_ENV === "production";
  const allowPrivate = !production || env.NUMMO_WEBHOOK_ALLOW_PRIVATE === "1";
  return { requireHttps: !allowPrivate, allowPrivate };
}

const v4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // this host
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier NAT, and some clouds' metadata
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, including 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) v4.addSubnet(net, bits, "ipv4");

// For IPv6 the short list is what is public: global unicast. That leaves out loopback, unique-local,
// link-local, IPv4-mapped (::ffff:127.0.0.1) and NAT64 addresses without naming each.
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Special = new BlockList();
v6Special.addSubnet("2001::", 23, "ipv6"); // protocol assignments, including Teredo
v6Special.addSubnet("2001:db8::", 32, "ipv6"); // documentation
v6Special.addSubnet("2002::", 16, "ipv6"); // 6to4: carries an IPv4 address

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !v4.check(address, "ipv4");
  if (family === 6) return v6Global.check(address, "ipv6") && !v6Special.check(address, "ipv6");
  return false;
}

export class WebhookTargetError extends Error {}

export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const resolveHost: Resolve = (host) => dnsLookup(host, { all: true, verbatim: true });

/** The addresses to connect to, all of them checked. */
async function resolveTarget(url: URL, policy: WebhookPolicy, resolve: Resolve) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = isIP(host);
  const addresses = literal ? [{ address: host, family: literal }] : await resolve(host);
  if (addresses.length === 0) throw new WebhookTargetError(`${host} does not resolve`);
  if (!policy.allowPrivate && !addresses.every((a) => isPublicAddress(a.address))) {
    throw new WebhookTargetError(`${host} is not a public address`);
  }
  return addresses;
}

/** Check an endpoint before it is saved. A name that does not resolve yet is accepted; each delivery checks again. */
export async function checkWebhookUrl(url: URL, policy: WebhookPolicy, resolve: Resolve = resolveHost) {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new WebhookTargetError("webhook endpoints must use https");
  if (policy.requireHttps && url.protocol !== "https:") throw new WebhookTargetError("webhook endpoints must use https");
  if (policy.allowPrivate) return;
  try {
    await resolveTarget(url, policy, resolve);
  } catch (e) {
    if (e instanceof WebhookTargetError) throw e;
  }
}

/**
 * POST to the address that was checked, and return the status. Redirects are not
 * followed (they could lead back inside), and the response body is dropped
 * unread: nothing of it is stored.
 */
export async function postWebhook(
  target: string,
  opts: { headers: Record<string, string>; body: string; timeoutMs: number; policy: WebhookPolicy; resolve?: Resolve },
): Promise<number> {
  const url = new URL(target);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new WebhookTargetError("webhook endpoints must use https");
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const timedOut = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error(`no answer within ${opts.timeoutMs} ms`)), { once: true }));
  const addresses = await Promise.race([resolveTarget(url, opts.policy, opts.resolve ?? resolveHost), timedOut]);
  const lookup: LookupFunction = (_host, o, cb) => (o.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family));

  const answer = new Promise<number>((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      { method: "POST", agent: false, lookup, signal, headers: { ...opts.headers, "content-length": Buffer.byteLength(opts.body) } },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
  return Promise.race([answer, timedOut]);
}
