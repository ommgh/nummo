/**
 * The files that let other people's agents find and pay for your API: an
 * OpenAPI document with prices, and an llms.txt. Build them from the same
 * pricing config and routes the app uses, and serve them from its origin:
 *
 *   const { openapi, llmsTxt } = discovery({
 *     baseUrl: "https://api.example.com",
 *     title: "Example AI",
 *     payPerUse: config.payPerUse,
 *     topUps: config.topUps,
 *     routes: [
 *       { method: "POST", path: "/chat", summary: "Ask a question", featureId: "message" },
 *       { method: "POST", path: "/credits", summary: "Buy credits", topUp: "credits" },
 *     ],
 *   });
 *   app.get("/openapi.json", (c) => c.json(openapi, 200, { "cache-control": "max-age=300" }));
 *   app.get("/llms.txt", (c) => c.text(llmsTxt));
 *
 * The format is the MPP discovery draft (draft-payment-discovery-01): prices
 * are in `x-payment-info.offers[]` on each paid operation. The 402 a route
 * really answers with is always what counts, and `paywall` makes that one.
 */

/** Circle's USDC: the `currency` of every offer. */
const USDC = {
  mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};

export type DiscoveryRoute = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** As your router takes it: "/images/:id" becomes "/images/{id}". */
  path: string;
  summary: string;
  description?: string;
  /** The feature `paywall` gates the route with. It must have a `payPerUse` price. */
  featureId?: string;
  /** Units one request uses. Default 1, as in `paywall`; "varies" when it depends on the request. */
  value?: number | string | "varies";
  /** Instead of `featureId`: the route sells this feature's balance, at its `topUps` price. */
  topUp?: string;
  /** JSON Schemas of the JSON body and of the successful response. Agents skip routes they cannot call. */
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
};

/** The parts of the pricing config that hold prices; pass them as they are. */
type Price = { feature: string; price: bigint | string; per?: number | string };

export type DiscoveryOptions = {
  /** Your app's public origin, not nummo's. */
  baseUrl: string;
  title: string;
  description?: string;
  version?: string;
  routes: DiscoveryRoute[];
  payPerUse?: Price[];
  topUps?: (Price & { min?: bigint | string; max?: bigint | string })[];
  /** Which USDC you are paid in. Default mainnet; use devnet with a test key. */
  network?: "mainnet" | "devnet";
  /** Up to five, such as "compute", "data" or "media". */
  categories?: string[];
  /** Your documentation, for people. */
  homepage?: string;
};

export type PaymentOffer = { intent: "charge"; method: "solana"; amount: string | null; currency: string; description: string };

export function discovery(opts: DiscoveryOptions) {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const currency = USDC[opts.network ?? "mainnet"];
  if (opts.routes.length === 0) throw new Error("discovery: list at least one route");
  const paths: Record<string, Record<string, unknown>> = {};
  const lines: string[] = [];

  for (const r of opts.routes) {
    const offer = offerFor(r, opts, currency);
    const path = r.path.replace(/:(\w+)/g, "{$1}");
    const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    const operations = (paths[path] ??= {});
    const method = r.method.toLowerCase();
    if (operations[method]) throw new Error(`discovery: ${r.method} ${r.path} is listed twice`);
    operations[method] = {
      summary: r.summary,
      ...(r.description ? { description: r.description } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(offer ? { "x-payment-info": { offers: [offer] } } : {}),
      ...(r.request ? { requestBody: { required: true, content: { "application/json": { schema: r.request } } } } : {}),
      responses: {
        "200": { description: "Successful response", ...(r.response ? { content: { "application/json": { schema: r.response } } } : {}) },
        ...(offer ? { "402": { description: "Payment Required" } } : {}),
      },
    };
    lines.push(`- \`${r.method} ${base}${path}\`: ${r.summary}. ${offer ? offer.description : "Free"}.`);
  }

  const openapi = {
    openapi: "3.1.0" as const,
    info: { title: opts.title, version: opts.version ?? "1.0.0", ...(opts.description ? { description: opts.description } : {}) },
    "x-service-info": {
      ...(opts.categories?.length ? { categories: opts.categories } : {}),
      docs: { ...(opts.homepage ? { homepage: opts.homepage } : {}), llms: `${base}/llms.txt` },
    },
    servers: [{ url: base }],
    paths,
  };

  const llmsTxt = [
    `# ${opts.title}`,
    ...(opts.description ? [`> ${opts.description}`] : []),
    `Schemas and prices: ${base}/openapi.json`,
    `## Routes\n\n${lines.join("\n")}`,
    `## Paying\n\nCall a paid route without a payment and it answers 402 with what to pay, in USDC on Solana${opts.network === "devnet" ? " devnet" : ""}, over x402 (the PAYMENT-REQUIRED header) or MPP (WWW-Authenticate: Payment). Pay and send the request again. The price in the 402 is the one that counts.`,
    ...(opts.homepage ? [`## More\n\n- [Documentation](${opts.homepage})`] : []),
  ].join("\n\n");

  return { openapi, llmsTxt: `${llmsTxt}\n` };
}

/** What one request costs, or null for a free route. A route naming a feature with no price is a mistake, not a free route. */
function offerFor(r: DiscoveryRoute, opts: DiscoveryOptions, currency: string): PaymentOffer | null {
  const offer = (amount: string | null, description: string): PaymentOffer => ({ intent: "charge", method: "solana", amount, currency, description });
  const at = `${r.method} ${r.path}`;
  if (r.topUp !== undefined && r.featureId !== undefined) throw new Error(`discovery: ${at} has both featureId and topUp; a route has one price`);
  if (r.topUp !== undefined) {
    const t = opts.topUps?.find((x) => x.feature === r.topUp);
    if (!t) throw new Error(`discovery: ${at} sells ${r.topUp}, which has no price in topUps`);
    // The config's own defaults for min and max.
    const [min, max] = [t.min ?? 1_000_000n, t.max ?? 1_000_000_000n].map((v) => usdcText(BigInt(v)));
    return offer(null, `You choose the amount, from ${min} to ${max} USDC; ${usdcText(BigInt(t.price))} USDC buys ${t.per ?? 1} ${t.feature}`);
  }
  if (r.featureId === undefined) return null;
  const p = opts.payPerUse?.find((x) => x.feature === r.featureId);
  if (!p) throw new Error(`discovery: ${at} uses ${r.featureId}, which has no price in payPerUse`);
  const price = BigInt(p.price);
  const per = scaled(p.per ?? 1);
  if (r.value === "varies") return offer(null, `${usdcText(price)} USDC per ${p.per ?? 1} ${p.feature}; the amount depends on the request`);
  // As nummo charges it: rounded up to the next base unit, and never nothing.
  const units = scaled(r.value ?? 1) * price;
  const amount = (units + per - 1n) / per || 1n;
  return offer(amount.toString(), `${usdcText(amount)} USDC per request`);
}

/** A quantity of up to 9 decimal places as an integer, so prices are exact. */
function scaled(v: number | string): bigint {
  const [whole, frac = ""] = (typeof v === "number" ? v.toFixed(9) : v).split(".");
  if (!/^\d+$/.test(whole!) || !/^\d{0,9}$/.test(frac)) throw new RangeError(`discovery: invalid quantity ${v}`);
  const n = BigInt(whole! + frac.padEnd(9, "0"));
  if (n === 0n) throw new RangeError("discovery: a quantity must be greater than 0");
  return n;
}

function usdcText(base: bigint): string {
  const s = base.toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)}`.replace(/\.?0+$/, "");
}
