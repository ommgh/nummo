/**
 * TypeScript client for the nummo API (doc 04).
 *
 *   const nummo = new Nummo({ secretKey: process.env.NUMMO_SECRET_KEY });
 *   const { allowed } = await nummo.check({ customerId, featureId: "premium_message" });
 *   await nummo.track({ customerId, featureId: "premium_message", value: 1 });
 *
 * Failure mode (doc 02): the client fails open by default. If the API cannot be
 * reached, `check` returns `allowed: true` with `failedOpen: true`, and `track`
 * is queued and resent in the background. Every tracked event carries an
 * idempotency key, so a resend can never be counted twice. Features listed in
 * `failClosed` are refused instead when the API is unreachable, and so is anyone
 * spending with a spend key: a leaked or empty key must not become free usage.
 *
 * The queue is in memory. Send what is left before the process exits:
 *
 *   process.once("SIGTERM", async () => { await nummo.flush(); process.exit(0); });
 */

export { discovery, type DiscoveryOptions, type DiscoveryRoute, type PaymentOffer } from "./discovery.ts";

export type Quantity = number | string;

export type NummoOptions = {
  secretKey?: string;
  /** The nummo API. Default: NUMMO_API_URL, then http://localhost:8787 outside production. */
  baseUrl?: string;
  /** Per-request timeout. Default 5 seconds. */
  timeoutMs?: number;
  /** Feature ids, or model names, that must be refused, not allowed, when the API is unreachable. */
  failClosed?: string[];
  /** Max queued events kept in memory while the API is unreachable. Default 10,000. */
  maxQueue?: number;
  /**
   * Told of each queued event that will never be sent: the API refused it, or the
   * queue was full (`queue_full`). Default: log it with console.error.
   */
  onDrop?: (event: QueuedEvent, reason: { code: string; message: string }) => void;
  fetch?: typeof fetch;
};

/** Charge usage to a spend key and apply its limits: by id, or by the key a caller sent. */
export type KeyRef = { keyId?: string; key?: string };

export type CheckParams = KeyRef & {
  customerId: string;
  featureId: string;
  requiredBalance?: Quantity;
  sendEvent?: boolean;
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  lock?: { lockId: string; expiresAt: number | Date };
};

export type CheckResponse = {
  allowed: boolean;
  customerId: string;
  featureId: string;
  type?: "boolean" | "metered" | "credit_system";
  requiredBalance?: string | null;
  available?: string | null;
  balances?: { featureId: string; balance: string; rate: string }[];
  overage?: { allowed: boolean; headroom: string } | null;
  nextResetAt?: string | null;
  lock?: { lockId: string; expiresAt: string };
  event?: TrackResponse;
  /** True when the API was unreachable, so `allowed` came from the fail-open policy and not from a balance. */
  failedOpen?: boolean;
};

export type TrackParams = KeyRef & {
  customerId: string;
  featureId: string;
  value?: Quantity;
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  occurredAt?: Date;
};

export type TrackResponse = {
  id: string;
  customerId: string;
  featureId: string;
  value: string;
  deducted: { featureId: string; amount: string }[];
  overage: { featureId: string; units: string; amount: string } | null;
  unabsorbed: string;
  replayed: boolean;
};

export type TrackTokensParams = KeyRef & {
  customerId: string;
  model: string;
  usage: TokenUsage;
  idempotencyKey?: string;
  properties?: Record<string, unknown>;
  occurredAt?: Date;
};

export type TrackTokensResponse = { customerId: string; model: string; events: (TrackResponse & { kind: keyof TokenUsage })[] };

/** Usage waiting to be resent: what was passed to `track` or `trackTokens`. */
export type QueuedEvent =
  | { kind: "track"; params: TrackParams & { idempotencyKey: string; occurredAt: Date } }
  | { kind: "tokens"; params: TrackTokensParams & { idempotencyKey: string; occurredAt: Date } };

export class NummoApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** More about some errors: `budget_exceeded` has limit, window, spent, requested and resetsAt. */
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "NummoApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** The API could not be reached, timed out, or failed with a 5xx. */
export class NummoUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "NummoUnavailableError";
  }
}

const q = (v: Quantity | undefined) => (v === undefined ? undefined : typeof v === "number" ? numberToDecimal(v) : v);

function numberToDecimal(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new RangeError(`invalid quantity ${n}`);
  return n.toFixed(9).replace(/\.?0+$/, "") || "0";
}

/** A payment is confirmed on-chain before the API answers, which can take most of a minute. */
const PAYMENT_TIMEOUT_MS = 60_000;

const SPEND_KEY = /^(?:Bearer\s+)?nummo_ck_/i;

/**
 * The headers of a request that nummo needs: payments, spend keys and wallet
 * sign-ins. Never the app's own bearer tokens or API keys.
 */
function forwardable(request: Request) {
  const headers: Record<string, string> = {};
  for (const name of ["payment-signature", "x-payment", "sign-in-with-x", "accept"]) {
    const v = request.headers.get(name);
    if (v) headers[name] = v;
  }
  const auth = request.headers.get("authorization") ?? "";
  if (/^payment\s/i.test(auth) || (SPEND_KEY.test(auth) && /^bearer\s/i.test(auth))) headers.authorization = auth;
  const apiKey = request.headers.get("x-api-key") ?? "";
  if (apiKey.startsWith("nummo_ck_")) headers["x-api-key"] = apiKey;
  return {
    request: { method: request.method, url: request.url, headers },
    paying: isPaying(headers),
    /** The caller spends a balance of their own, so an outage must not serve them for free. */
    spending: !!(headers["x-api-key"] || headers["sign-in-with-x"] || SPEND_KEY.test(headers.authorization ?? "")),
  };
}

const isPaying = (headers: Record<string, string>) => !!(headers["payment-signature"] || headers["x-payment"] || /^payment\s/i.test(headers.authorization ?? ""));

function unavailable(paying: boolean): Response {
  const message = paying ? "billing is unavailable; send this same request again shortly, and do not pay again" : "billing is unavailable; try again shortly";
  return Response.json({ error: { code: "unavailable", message } }, { status: 503, headers: { "retry-after": "5" } });
}

/** The features the config derives for a model (`models` in @usenummo/config). */
function modelFeatureIds(model: string): string[] {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const stem = /^[a-z]/.test(slug) ? slug : `m_${slug}`;
  return ["output", "input", "cached_input"].map((kind) => `${stem}_${kind}`);
}

/** 1 USDC = 1_000_000 base units. usdc("0.01") === 10_000n */
export function usdc(amount: string | number): bigint {
  const [whole, frac = ""] = String(amount).split(".");
  if (!/^\d+$/.test(whole!) || !/^\d{0,6}$/.test(frac)) throw new RangeError(`invalid USDC amount ${amount}`);
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

export class Nummo {
  private readonly key: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly failClosed: Set<string>;
  private readonly maxQueue: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onDrop: NonNullable<NummoOptions["onDrop"]>;
  private readonly queue: { event: QueuedEvent; attempts: number }[] = [];
  /** The queued item being sent now. */
  private sending: { event: QueuedEvent; attempts: number } | null = null;
  private flushing: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: NummoOptions = {}) {
    const key = opts.secretKey ?? process.env.NUMMO_SECRET_KEY;
    if (!key) throw new Error("nummo: pass secretKey or set NUMMO_SECRET_KEY");
    this.key = key;
    const baseUrl = opts.baseUrl || process.env.NUMMO_API_URL;
    // In production the localhost default would answer nothing, and fail open on every check.
    if (!baseUrl && process.env.NODE_ENV === "production") throw new Error("nummo: pass baseUrl or set NUMMO_API_URL");
    this.baseUrl = (baseUrl || "http://localhost:8787").replace(/\/$/, "");
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.failClosed = new Set(opts.failClosed ?? []);
    this.maxQueue = opts.maxQueue ?? 10_000;
    this.fetchImpl = opts.fetch ?? fetch;
    this.onDrop = opts.onDrop ?? ((event, reason) => console.error(`nummo: dropped a ${event.kind} event (${reason.code}: ${reason.message})`, event.params));
  }

  /** Number of events waiting to be resent. */
  get pending(): number {
    return this.queue.length;
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // The body can stall or be cut off after the headers arrived; that is an outage too.
      text = await res.text();
    } catch (e) {
      throw new NummoUnavailableError(`nummo API unreachable: ${(e as Error).message}`, { cause: e });
    }
    // Not always JSON: a proxy in front of the API can answer 502 or 429 with an HTML page.
    let json: { error?: { code?: string; message?: string; details?: unknown } } | null = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      if (res.ok) throw new NummoUnavailableError(`nummo API returned a body that is not JSON (status ${res.status})`);
    }
    // 501 (not built yet) and settlement_unavailable (not configured) are definite answers, not outages,
    // so they must not fail open.
    const definite = res.status === 501 || json?.error?.code === "settlement_unavailable";
    // A 429 is temporary too: check fails open and track is queued and resent with its idempotency key.
    if (res.status === 429) throw new NummoUnavailableError(`nummo API rate limit: ${json?.error?.message ?? text}`);
    if (res.status >= 500 && !definite) throw new NummoUnavailableError(`nummo API error ${res.status}: ${json?.error?.message ?? text}`);
    if (!res.ok) throw new NummoApiError(res.status, json?.error?.code ?? "unknown", json?.error?.message ?? text, json?.error?.details);
    return json as T;
  }

  /**
   * May this customer do this? Fails open unless the feature is in `failClosed`.
   * With a spend key it fails closed, and a budget that is used up throws a
   * NummoApiError with code `budget_exceeded` (403): paying does not raise it.
   */
  async check(p: CheckParams): Promise<CheckResponse> {
    const idempotencyKey = p.sendEvent ? (p.idempotencyKey ?? crypto.randomUUID()) : p.idempotencyKey;
    try {
      return await this.request<CheckResponse>("POST", "/v1/check", {
        ...p,
        idempotencyKey,
        requiredBalance: q(p.requiredBalance),
        lock: p.lock ? { lockId: p.lock.lockId, expiresAt: new Date(p.lock.expiresAt).toISOString() } : undefined,
      });
    } catch (e) {
      if (!(e instanceof NummoUnavailableError)) throw e;
      const allowed = !this.failClosed.has(p.featureId) && !p.key && !p.keyId;
      // A fail-open check with sendEvent still owes the usage: queue it.
      if (allowed && p.sendEvent) {
        const params = { customerId: p.customerId, featureId: p.featureId, value: p.requiredBalance ?? 1, idempotencyKey: idempotencyKey!, properties: p.properties };
        this.enqueue({ kind: "track", params: { ...params, occurredAt: new Date() } });
      }
      return { allowed, customerId: p.customerId, featureId: p.featureId, failedOpen: true };
    }
  }

  /**
   * Record usage. Returns null if the API was unreachable and the event was
   * queued for resend.
   */
  track(p: TrackParams): Promise<TrackResponse | null> {
    return this.sendOrQueue<TrackResponse>({ kind: "track", params: { ...p, idempotencyKey: p.idempotencyKey ?? crypto.randomUUID(), occurredAt: p.occurredAt ?? new Date() } });
  }

  private async sendOrQueue<T>(event: QueuedEvent): Promise<T | null> {
    try {
      return await this.send<T>(event);
    } catch (e) {
      if (!(e instanceof NummoUnavailableError)) throw e;
      this.enqueue(event);
      return null;
    }
  }

  private send<T>(event: QueuedEvent): Promise<T> {
    const occurredAt = event.params.occurredAt.toISOString();
    return event.kind === "track"
      ? this.request<T>("POST", "/v1/track", { ...event.params, value: q(event.params.value ?? 1), occurredAt })
      : this.request<T>("POST", "/v1/track/tokens", { ...event.params, usage: tokenUsage(event.params.usage), occurredAt });
  }

  private enqueue(event: QueuedEvent) {
    if (this.queue.length >= this.maxQueue) {
      // Make room by dropping the oldest, but not the one being sent: it may be recorded already.
      const [oldest] = this.queue.splice(this.queue[0] === this.sending ? 1 : 0, 1);
      this.drop(oldest?.event ?? event, { code: "queue_full", message: `more than ${this.maxQueue} events are waiting` });
      if (!oldest) return;
    }
    this.queue.push({ event, attempts: 0 });
    this.schedule();
  }

  private drop(event: QueuedEvent, reason: { code: string; message: string }) {
    try {
      this.onDrop(event, reason);
    } catch (e) {
      console.error("nummo: onDrop threw", e);
    }
  }

  private schedule() {
    if (this.timer || this.queue.length === 0) return;
    const attempts = this.queue[0]?.attempts ?? 0;
    const delay = Math.min(1_000 * 2 ** attempts, 60_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
    this.timer.unref?.();
  }

  /**
   * Resend queued events now. Resolves when the queue is empty, or when the API
   * is still unreachable or refuses the secret key; `pending` says how many are
   * left. Call it when your process shuts down, or what is queued is lost.
   */
  flush(): Promise<void> {
    this.flushing ??= (async () => {
      try {
        while (this.queue.length) {
          const item = (this.sending = this.queue[0]!);
          try {
            await this.send(item.event);
          } catch (e) {
            if (e instanceof NummoUnavailableError || isKeyProblem(e, item.event)) {
              item.attempts++;
              return;
            }
            // It will not succeed on a retry.
            this.drop(item.event, { code: e instanceof NummoApiError ? e.code : "invalid", message: (e as Error).message });
          }
          const at = this.queue.indexOf(item);
          if (at >= 0) this.queue.splice(at, 1);
        }
      } finally {
        this.sending = null;
        this.flushing = null;
        this.schedule();
      }
    })();
    return this.flushing;
  }

  /**
   * Put a customer on a plan. Free plans attach at once. A paid plan returns a
   * `checkoutUrl` where the customer connects a wallet and signs once. Moving
   * from a paid plan: an upgrade returns a checkout for the prorated difference;
   * a downgrade returns `status: "scheduled"` and takes effect at the period end.
   * Attaching the current plan again cancels a scheduled downgrade. A `discountCode`
   * that cannot be used is refused with `discount_not_available`.
   */
  attach(p: { customerId: string; planId: string; version?: number; successUrl?: string; skipPayment?: boolean; discountCode?: string }) {
    return this.request<AttachResponse>("POST", "/v1/attach", p);
  }

  /** What attaching a plan would do and cost now, without changing anything. */
  preview(p: { customerId: string; planId: string; version?: number; discountCode?: string }) {
    return this.request<PreviewResponse>("POST", "/v1/preview", p);
  }

  /**
   * A one-off purchase of a feature's balance (configured under `topUps`).
   * `amount` is in token base units: `usdc("10")` from @usenummo/config.
   * Returns a checkout URL where the customer pays with one signature.
   */
  topUp(p: { customerId: string; featureId: string; amount: bigint | string; successUrl?: string }) {
    return this.request<{ checkoutUrl: string; featureId: string; quantity: string; amount: string }>("POST", "/v1/topups", {
      ...p,
      amount: p.amount.toString(),
    });
  }

  /**
   * A link to the hosted customer portal: plan, ceiling, usage, receipts, plan
   * changes, top-ups, and cancel signed by the customer's wallet. Valid for an hour;
   * create one each time the customer opens billing.
   */
  portal(p: { customerId: string; returnUrl?: string }) {
    return this.request<{ url: string; expiresAt: string }>("POST", "/v1/portal", p);
  }

  /** Compare nummo's records with the chain (doc 04, `nummo verify`). */
  verify() {
    return this.request<VerifyReport>("GET", "/v1/verify");
  }

  readonly plans = {
    list: () => this.request<PlanList>("GET", "/v1/plans"),
    /** Register the on-chain plan created for a plan version; the server checks its terms on-chain first. */
    publish: (planId: string, version: number, address: string) =>
      this.request<{ planId: string; version: number; address: string; owner: string; mint: string }>(
        "POST",
        `/v1/plans/${encodeURIComponent(planId)}/versions/${version}/publish`,
        { address },
      ),
  };

  /**
   * Autopay: collect amounts you worked out yourself from a customer who signed
   * a plan with `autopay: { cap, period }`. No signature is needed per charge.
   */
  readonly charges = {
    /**
     * `amount` is in token base units: `usdc("12.50")` from @usenummo/config. Queued here and pulled by
     * the worker within seconds. Repeating an `idempotencyKey` returns the first charge. A charge that
     * does not fit in what is left of the cap is refused whole with `ceiling_exceeded`.
     */
    create: (p: { customerId: string; amount: bigint | string; description: string; idempotencyKey: string; metadata?: Record<string, string> }) =>
      this.request<Charge>("POST", "/v1/charges", { ...p, amount: p.amount.toString() }),
    get: (id: string) => this.request<Charge>("GET", `/v1/charges/${encodeURIComponent(id)}`),
    list: (p: { customerId?: string; status?: ChargeStatus; limit?: number; cursor?: string } = {}) => {
      const qs = new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      return this.request<{ charges: Charge[]; nextCursor: string | null }>("GET", `/v1/charges${qs.size ? `?${qs}` : ""}`);
    },
    /** Drop a charge that has not been collected. Refused with `charge_not_voidable` once it is paid, failed or in flight. */
    void: (id: string) => this.request<Charge>("POST", `/v1/charges/${encodeURIComponent(id)}/void`, {}),
  };

  readonly webhooks = {
    get: () => this.request<{ endpoint: WebhookEndpoint | null }>("GET", "/v1/webhook"),
    /** Set the endpoint events are POSTed to. Returns the signing secret. Replaces any previous endpoint. */
    set: (url: string) => this.request<{ endpoint: WebhookEndpoint }>("PUT", "/v1/webhook", { url }),
    remove: () => this.request<{ endpoint: null }>("DELETE", "/v1/webhook"),
  };

  readonly balances = {
    finalize: (p: { lockId: string; action: "confirm" | "release"; overrideValue?: Quantity; properties?: Record<string, unknown> }) =>
      this.request<{ lockId: string; status: string; event: TrackResponse | null }>("POST", "/v1/balances/finalize", {
        ...p,
        overrideValue: q(p.overrideValue),
      }),
    grant: (p: { customerId: string; featureId: string; amount: Quantity; expiresAt?: Date | null; source?: "manual" | "reward" | "topup" }) =>
      this.request<{ grantId: string }>("POST", "/v1/balances", { ...p, amount: q(p.amount), expiresAt: p.expiresAt?.toISOString() ?? null }),
  };

  readonly customers = {
    list: (p: { search?: string; limit?: number; offset?: number } = {}) => {
      const qs = new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      return this.request<{ total: number; customers: CustomerSummary[] }>("GET", `/v1/customers${qs.size ? `?${qs}` : ""}`);
    },
    get: (id: string) => this.request<Customer>("GET", `/v1/customers/${encodeURIComponent(id)}`),
    /** What the customer signed for autopay, what is left of it, and whether their wallet covers it. Null until they have signed. */
    autopay: (id: string) => this.request<{ customerId: string; autopay: Autopay | null }>("GET", `/v1/customers/${encodeURIComponent(id)}/autopay`),
    invoices: (id: string) => this.request<{ invoices: Invoice[] }>("GET", `/v1/customers/${encodeURIComponent(id)}/invoices`),
    upsert: (id: string, p: { name?: string | null; email?: string | null } = {}) =>
      this.request<Customer>("PUT", `/v1/customers/${encodeURIComponent(id)}`, p),
    /**
     * Erase a customer's personal data. Invoices and payments are kept under `anonymizedId`.
     * Refused with `customer_delete_blocked` while a paid subscription is live or a payment is in flight.
     */
    delete: (id: string) => this.request<{ id: string; deleted: true; anonymizedId: string }>("DELETE", `/v1/customers/${encodeURIComponent(id)}`),
  };

  /**
   * Gate a route for agents and other callers without a plan (milestone M4).
   * A signed-in customer with the balance is served from it; anyone else gets
   * a `402 Payment Required` offering x402 and MPP, and is served once they
   * pay. Paid requests are recorded in nummo against the customer, or against
   * the paying wallet (`wallet:<address>`). The price comes from `payPerUse`
   * in the pricing config.
   *
   *   const gate = nummo.paywall({ featureId: "premium_message", identify: (req) => userIdFrom(req) });
   *   app.post("/agent/chat", gate.hono(), handler);              // Hono
   *   const r = await gate.check(request);                        // anything with web Requests
   *   if (!r.ok) return r.response;                               // the 402 (or 503)
   *   return withHeaders(await handler(request), r.headers);      // receipts go back to the payer
   *
   * A caller can also spend a balance they bought (`creditStore`): with a spend
   * key, as `Authorization: Bearer nummo_ck_...` or `X-Api-Key`, or by signing in
   * with their wallet (`SIGN-IN-WITH-X`; set `publicUrl`). The response carries
   * `X-Balance-Remaining`. When the balance runs out the 402 says where to buy
   * more; a bad key is a 401, and an exceeded budget a 403.
   *
   * Only these headers are sent to nummo: `payment-signature`, `x-payment`,
   * `sign-in-with-x`, `accept`, and `authorization` or `x-api-key` when they hold
   * an MPP credential or a spend key, never your app's own tokens.
   *
   * If the API cannot be reached, a customer from `identify` is served (fail
   * open, unless the feature is in `failClosed`) and anyone else gets a 503.
   */
  paywall(opts: PaywallOptions) {
    const run = async (request: Request): Promise<PaywallResult> => {
      const customerId = (await opts.identify?.(request)) ?? undefined;
      const value = typeof opts.value === "function" ? await opts.value(request) : (opts.value ?? 1);
      const properties = typeof opts.properties === "function" ? await opts.properties(request) : opts.properties;
      const { request: forwarded, paying, spending } = forwardable(request);
      try {
        const r = await this.pay({
          request: forwarded,
          featureId: opts.featureId,
          value,
          customerId,
          idempotencyKey: (await opts.idempotencyKey?.(request)) ?? undefined,
          properties,
          description: opts.description,
          publicUrl: opts.publicUrl,
          creditsUrl: opts.creditsUrl && new URL(opts.creditsUrl, opts.publicUrl ?? request.url).toString(),
        });
        if (r.status === "payment_required") {
          return { ok: false, response: new Response(r.response.body, { status: r.response.status, headers: r.response.headers }), price: r.price };
        }
        return { ok: true, customerId: r.customerId, paid: r.status === "paid", headers: r.headers, event: r.event };
      } catch (e) {
        if (!(e instanceof NummoUnavailableError)) throw e;
        if (customerId && !spending && !this.failClosed.has(opts.featureId)) {
          return { ok: true, customerId, paid: false, headers: {}, event: null, failedOpen: true };
        }
        return { ok: false, response: unavailable(paying), price: null };
      }
    };
    return {
      check: run,
      /** Hono middleware: answers the 402 itself, or runs the route and adds the payment receipt headers. */
      hono:
        () =>
        async (c: { req: { raw: Request }; res: Response; set: (key: "nummo", value: PaywallGranted) => void }, next: () => Promise<void>) => {
          const r = await run(c.req.raw);
          if (!r.ok) return r.response;
          c.set("nummo", r);
          await next();
          for (const [k, v] of Object.entries(r.headers)) c.res.headers.set(k, v);
        },
      /** Wrap a fetch-style handler (Next.js route handlers, Workers, Bun, Deno). */
      fetch: (handler: (request: Request, grant: PaywallGranted) => Response | Promise<Response>) => async (request: Request) => {
        const r = await run(request);
        if (!r.ok) return r.response;
        const res = await handler(request, r);
        const out = new Response(res.body, res);
        for (const [k, v] of Object.entries(r.headers)) out.headers.set(k, v);
        return out;
      },
    };
  }

  /** The call behind `paywall`: forward a request's payment headers to nummo. */
  pay(p: {
    request: { method: string; url: string; headers: Record<string, string> };
    featureId: string;
    value?: Quantity;
    customerId?: string;
    idempotencyKey?: string;
    properties?: Record<string, unknown>;
    description?: string;
    publicUrl?: string;
    creditsUrl?: string;
  }) {
    const timeout = isPaying(p.request.headers) ? Math.max(this.timeoutMs, PAYMENT_TIMEOUT_MS) : undefined;
    return this.request<PayResponse>("POST", "/v1/pay", { ...p, value: q(p.value) }, timeout);
  }

  /**
   * A route that sells credits to agents for one x402 or MPP payment, no account
   * and no browser. The price comes from `topUps` in the pricing config. A wallet
   * that buys for the first time gets a spend key, once, to use on routes behind
   * `paywall`; with a spend key on the request, the credits go to that key.
   *
   *   const credits = nummo.creditStore({ featureId: "credits" });
   *   app.post("/credits", credits.hono());                       // Hono
   *   export const POST = credits.fetch;                          // fetch-style routes
   *   const { ok, response } = await credits.check(request);      // anything with web Requests
   *
   * The buyer picks an amount in USDC with `?amount=5`; without one it is the
   * smallest purchase. Resending the same payment never buys twice, so it is the
   * way to retry. A wallet that lost its key signs in (`SIGN-IN-WITH-X`, needs
   * `publicUrl`) without paying and gets a new one.
   */
  creditStore(opts: CreditStoreOptions) {
    const run = async (request: Request): Promise<CreditStoreResult> => {
      const { request: forwarded, paying } = forwardable(request);
      const asked = new URL(request.url).searchParams.get("amount");
      const invalid = (message: string) => ({ ok: false as const, response: Response.json({ error: { code: "invalid_request", message } }, { status: 400 }), result: null });
      let amount: bigint | undefined;
      try {
        amount = asked === null ? undefined : usdc(asked);
      } catch {
        return invalid('amount must be in USDC, such as "5" or "0.50"');
      }
      let r: TopUpPayResponse;
      try {
        r = await this.request<TopUpPayResponse>(
          "POST",
          "/v1/topups/pay",
          {
            request: forwarded,
            featureId: opts.featureId,
            amount,
            customerId: (await opts.identify?.(request)) ?? undefined,
            description: opts.description,
            publicUrl: opts.publicUrl,
          },
          paying ? Math.max(this.timeoutMs, PAYMENT_TIMEOUT_MS) : undefined,
        );
      } catch (e) {
        if (e instanceof NummoUnavailableError) return { ok: false, response: unavailable(paying), result: null };
        if (e instanceof NummoApiError && e.code === "invalid_request") return invalid(e.message);
        throw e;
      }
      if (r.status === "payment_required") {
        return { ok: false, response: new Response(r.response.body, { status: r.response.status, headers: r.response.headers }), result: r };
      }
      if (r.status === "pending") {
        const message = "the payment is not confirmed yet; send this same request again, and do not pay again";
        return { ok: false, response: Response.json({ purchase: r.purchase, message }, { status: 202, headers: { "retry-after": "5", "cache-control": "no-store" } }), result: r };
      }
      const { status: _, ...body } = r;
      const headers: Record<string, string> = { "cache-control": "no-store" };
      if (r.balance) headers["x-balance-remaining"] = r.balance.remaining;
      if (r.status === "completed") Object.assign(headers, r.headers);
      return { ok: true, response: Response.json({ ...body, headers: undefined }, { headers }), result: r };
    };
    return {
      check: run,
      /** A Hono handler. */
      hono: () => async (c: { req: { raw: Request } }) => (await run(c.req.raw)).response,
      /** A fetch-style handler (Next.js route handlers, Workers, Bun, Deno). */
      fetch: async (request: Request) => (await run(request)).response,
    };
  }

  /**
   * Keys that spend one customer's balance within limits: for an agent, a
   * teammate or a job. Check a key by passing it to `check`, `track` or
   * `checkTokens`, or let `paywall` read it from the request. Limits are in
   * credits for features drawn from a credit system. They cannot be changed;
   * make a new key and revoke the old one.
   */
  readonly keys = {
    /** `key` in the answer is shown this once. */
    create: (p: CreateKeyParams) =>
      this.request<SpendKey & { key: string }>("POST", "/v1/keys", {
        ...p,
        maxPerRequest: q(p.maxPerRequest),
        budget: p.budget && { ...p.budget, amount: q(p.budget.amount) },
        expiresAt: p.expiresAt?.toISOString(),
      }),
    /** Newest first, revoked and expired ones included. */
    list: (p: { customerId?: string; limit?: number } = {}) => {
      const qs = new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      return this.request<{ keys: SpendKey[] }>("GET", `/v1/keys${qs.size ? `?${qs}` : ""}`);
    },
    /** Takes effect at once. */
    revoke: (id: string) => this.request<{ id: string; revokedAt: string }>("DELETE", `/v1/keys/${encodeURIComponent(id)}`),
  };

  /**
   * Record a model call's tokens at the model's price (`models` in the pricing
   * config). Each kind of token is a usage event on the model's feature for it.
   * Returns null if the API was unreachable and the call was queued for resend.
   */
  trackTokens(p: TrackTokensParams): Promise<TrackTokensResponse | null> {
    tokenUsage(p.usage); // a bad quantity throws here, not in the queue
    return this.sendOrQueue<TrackTokensResponse>({ kind: "tokens", params: { ...p, idempotencyKey: p.idempotencyKey ?? crypto.randomUUID(), occurredAt: p.occurredAt ?? new Date() } });
  }

  /**
   * May this customer make this model call? Pass the expected tokens, for example
   * the prompt size and max output. Fails open like `check`, unless `failClosed`
   * names the model or one of its features.
   */
  async checkTokens(p: KeyRef & { customerId: string; model: string; usage: TokenUsage }): Promise<CheckResponse & { model: string }> {
    try {
      return await this.request<CheckResponse & { model: string }>("POST", "/v1/check/tokens", { ...p, usage: tokenUsage(p.usage) });
    } catch (e) {
      if (!(e instanceof NummoUnavailableError)) throw e;
      const features = modelFeatureIds(p.model);
      const allowed = !p.key && !p.keyId && ![p.model, ...features].some((f) => this.failClosed.has(f));
      return { allowed, customerId: p.customerId, featureId: features[0]!, model: p.model, failedOpen: true };
    }
  }

  readonly config = {
    /** Apply a config document (from @usenummo/config's toDocument). */
    push: (doc: unknown, opts: { dryRun?: boolean } = {}) =>
      this.request<{ changes: { kind: string; id: string; action: string }[]; dryRun: boolean }>(
        "PUT",
        `/v1/config${opts.dryRun ? "?dryRun=1" : ""}`,
        doc,
      ),
  };
}

/**
 * The API refused our secret key rather than this event, so the event is kept
 * until the key is fixed. A spend key named by the event can be refused too, and
 * waiting does not fix that.
 */
function isKeyProblem(e: unknown, event: QueuedEvent): boolean {
  if (!(e instanceof NummoApiError) || (e.status !== 401 && e.status !== 403)) return false;
  return e.code === "unauthorized" || !(event.params.key || event.params.keyId);
}

export type TokenUsage = { input?: Quantity; output?: Quantity; cachedInput?: Quantity };

function tokenUsage(u: TokenUsage) {
  return { input: q(u.input), output: q(u.output), cachedInput: q(u.cachedInput) };
}

export type PaidEvent = TrackResponse & {
  paid: { protocol: "x402" | "mpp"; signature: string; amount: string; wallet: string | null; invoiceId: string };
};

export type PayResponse =
  | { status: "allowed"; customerId: string; event: TrackResponse | null; headers: Record<string, string> }
  /** Not served. `response` is a 402, or a 401 (bad key or sign-in), 403 (over budget) or 409 (payment not confirmed yet). */
  | {
      status: "payment_required";
      response: { status: number; headers: Record<string, string>; body: string };
      price: { featureId: string; value: string; amount: string; payTo: string } | null;
    }
  /** `event` is null only if the payment settled but nummo could not record it (the API logs it). */
  | { status: "paid"; customerId: string; event: PaidEvent | null; headers: Record<string, string> };

export type PaywallOptions = {
  /** The metered feature the route uses. Agents pay its `payPerUse` price. */
  featureId: string;
  /** Units the request uses. Default 1. */
  value?: Quantity | ((request: Request) => Quantity | Promise<Quantity>);
  /** The signed-in customer, if any. Return undefined for agents and other anonymous callers. */
  identify?: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
  /** Shown to the payer in the challenge. */
  description?: string;
  properties?: Record<string, unknown> | ((request: Request) => Record<string, unknown> | Promise<Record<string, unknown>>);
  /**
   * Your id for this call, so a retry of it is not charged again. It must come
   * from something you trust: a caller who picks the id can replay an old call.
   */
  idempotencyKey?: (request: Request) => string | undefined | Promise<string | undefined>;
  /** Your public origin, such as "https://api.example.com". Lets wallets sign in to spend their credits. */
  publicUrl?: string;
  /** Where `creditStore` is mounted, as a URL or a path. Named to callers who run out. */
  creditsUrl?: string;
};

export type CreditStoreOptions = {
  /** The feature to sell, with a price under `topUps`. Usually a credit system. */
  featureId: string;
  /** The signed-in customer to credit, if any. Without one, or a spend key, the paying wallet is the customer. */
  identify?: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
  /** Shown to the payer in the challenge. */
  description?: string;
  /** Your public origin. Lets a wallet that lost its key sign in for a new one. */
  publicUrl?: string;
};

export type Purchase = {
  id: string;
  status: "completed" | "pending";
  featureId: string;
  quantity: string;
  amount: string;
  /** The transaction signature. */
  transaction: string | null;
};

export type TopUpPayResponse =
  | {
      status: "payment_required";
      response: { status: number; headers: Record<string, string>; body: string };
      price: { featureId: string; quantity: string; amount: string; payTo: string } | null;
    }
  | {
      status: "completed";
      purchase: Purchase;
      customerId: string | null;
      balance: { featureId: string; remaining: string } | null;
      /** The spend key, shown this once. Null unless this payment made the wallet a customer. */
      key: string | null;
      /** The payment had been used already; nothing was bought again. */
      replayed: boolean;
      headers: Record<string, string>;
    }
  | { status: "pending"; purchase: Purchase }
  | { status: "signed_in"; customerId: string; balance: { featureId: string; remaining: string }; key: string };

/** `ok` is true when `response` tells the caller about a purchase or a new key. */
export type CreditStoreResult = { ok: boolean; response: Response; result: TopUpPayResponse | null };

export type BudgetWindow = "hour" | "day" | "week" | "month" | "total";

export type CreateKeyParams = {
  customerId: string;
  name?: string;
  /** Features the key may use; a credit system covers everything drawn from it. Omit for any. */
  features?: string[];
  maxPerRequest?: Quantity;
  /** The most the key may use per UTC hour, day, week (from Monday), calendar month, or in all. */
  budget?: { amount: Quantity; window: BudgetWindow };
  expiresAt?: Date;
  /** Let the key run into billed overage. Off by default. */
  allowOverage?: boolean;
};

export type SpendKey = {
  id: string;
  customerId: string;
  name: string | null;
  /** The first characters of the key, for display. */
  prefix: string;
  features: string[] | null;
  maxPerRequest: string | null;
  /** `spent` is this window's usage. `resetsAt` is null for "total". */
  budget: { amount: string; window: BudgetWindow; spent: string; resetsAt: string | null } | null;
  allowOverage: boolean;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

export type PaywallGranted = {
  ok: true;
  customerId: string;
  /** True when the request was paid on the spot rather than from a balance. */
  paid: boolean;
  /** Payment receipt headers (`payment-response`, `payment-receipt`): add them to your response. */
  headers: Record<string, string>;
  event: TrackResponse | PaidEvent | null;
  failedOpen?: boolean;
};

export type PaywallResult = PaywallGranted | { ok: false; response: Response; price: { featureId: string; value: string; amount: string; payTo: string } | null };

export type Customer = {
  id: string;
  name: string | null;
  email: string | null;
  createdAt: string;
  subscriptions: {
    id: string;
    planId: string;
    planName: string;
    version: number;
    status: string;
    price: { amount: string; periodHours: number; period: string } | null;
    ceiling: string | null;
    /** The plan has a cap and no price: collect amounts with `charges.create`. */
    autopay: boolean;
    /** When its trial ends or ended. */
    trialEndsAt: string | null;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    cancelAt: string | null;
    wallet: string | null;
    subscriptionAddress: string | null;
    pastDueSince: string | null;
    nextRetryAt: string | null;
    endedReason: string | null;
    /** Set when an immediate plan change replaced it; it grants nothing and ends with its on-chain period. */
    replacedBy: string | null;
    /** A downgrade waiting for the period end. */
    scheduledChange: { planId: string; version: number; name: string; effectiveAt: string } | null;
    createdAt: string;
    endedAt: string | null;
  }[];
  /** Checkouts waiting for the customer to sign. */
  pendingCheckouts: { id: string; kind: "subscribe" | "change" | "topup"; status: string; planId: string | null; version: number | null; featureId: string | null; amount: string; expiresAt: string }[];
  balances: {
    featureId: string;
    balance: string;
    granted: string;
    breakdown: { grantId: string; source: string; amount: string; remaining: string; expiresAt: string | null }[];
  }[];
  invoices: Invoice[];
};

/**
 * queued: waiting for the worker. processing: its transaction is in flight. retrying: the last pull
 * failed and another will follow. failed: given up, because the retries ran out or the autopay ended.
 */
export type ChargeStatus = "queued" | "processing" | "retrying" | "succeeded" | "failed" | "voided";

/** Amounts are decimal USDC. */
export type Charge = {
  id: string;
  customerId: string;
  subscriptionId: string;
  amount: string;
  description: string;
  metadata: Record<string, string> | null;
  idempotencyKey: string | null;
  status: ChargeStatus;
  createdAt: string;
  paidAt: string | null;
  /** The last failed attempt, while the charge is not paid. */
  failure: { reason: string | null; message: string | null; nextRetryAt: string | null } | null;
  payment: { signature: string; amount: string; status: string; createdAt: string } | null;
};

/** What a customer signed for autopay and what is left of it. Amounts are decimal USDC. */
export type Autopay = {
  subscriptionId: string;
  planId: string;
  version: number;
  status: "active" | "past_due" | "canceling";
  cap: string;
  /** Collected this period. */
  used: string;
  /** Accepted, and not collected yet. */
  queued: string;
  /** The most one more charge can be. */
  remaining: string;
  periodHours: number;
  period: string;
  periodStart: string;
  resetsAt: string;
  endsAt: string | null;
  /** `balance` and the two answers are null when the wallet could not be read. */
  wallet: { address: string; balance: string | null; coversQueued: boolean | null; coversRemaining: boolean | null };
};

/** The code a checkout or preview applies, and what it takes off the first charge. */
export type AppliedDiscount = { code: string; amount: string; periods: number | "forever" };

/** Nothing is charged at signing; `firstCharge` is pulled when the trial ends. */
export type TrialTerms = { hours: number; firstCharge: string };

export type AttachResponse = {
  subscriptionId: string | null;
  status: "active" | "pending" | "scheduled" | "past_due" | "canceling";
  checkoutUrl: string | null;
  alreadyAttached: boolean;
  /** An upgrade from a paid plan: credit for the unused part of the period, and what is due now. */
  proration?: { credit: string; dueNow: string };
  discount?: AppliedDiscount;
  trial?: TrialTerms;
  /** A downgrade: when it takes effect. */
  effectiveAt?: string;
  replaced?: string[];
};

export type PreviewResponse = {
  change: "new" | "upgrade" | "downgrade" | "none" | "blocked";
  plan: { planId: string; version: number; name: string; price: { amount: string; periodHours: number; period: string } | null; ceiling: string | null };
  from: { planId: string; version: number; subscriptionId: string } | null;
  dueNow: string;
  credit: string;
  effectiveAt: string | null;
  signatureRequired: boolean;
  discount?: AppliedDiscount;
  trial?: TrialTerms;
  reason?: string;
};

export type CustomerSummary = {
  id: string;
  name: string | null;
  email: string | null;
  createdAt: string;
  plans: { planId: string; version: number; name: string; status: string; paid: boolean }[];
};

export type Invoice = {
  id: string;
  subscriptionId: string | null;
  kind: "activation" | "renewal" | "overage" | "topup" | "pay_per_use" | "charge";
  status: "open" | "paid" | "void" | "uncollectible";
  periodStart: string;
  total: string;
  amountPaid: string;
  createdAt: string;
  paidAt: string | null;
  lines: { kind: "base" | "overage" | "writeoff" | "proration" | "topup" | "pay_per_use" | "charge" | "discount" | "trial"; featureId: string | null; quantity: string | null; amount: string }[];
  payments: { signature: string; amount: string; status: string; createdAt: string }[];
};

export type VerifyReport = {
  env: "test" | "live";
  network: string;
  checkedAt: string;
  plans: number;
  subscriptions: number;
  ok: boolean;
  differences: { severity: "drift" | "notice"; kind: string; subject: string; message: string }[];
};

export type PlanList = {
  settlement: { network: string; mint: string; puller: string } | null;
  versions: {
    planId: string;
    version: number;
    name: string;
    status: string;
    paid: boolean;
    base: string;
    onchainTerms: { amount: string; periodHours: number; ceiling: string; period: string; planId: string; metadataUri: string } | null;
    published: { address: string; owner: string | null; publishedAt: string | null } | null;
  }[];
};

export type WebhookEndpoint = { id: string; url: string; secret: string; createdAt?: string };

/**
 * Check a webhook's X-Nummo-Signature header ("t=<unix>,v1=<hex>") against the
 * raw request body. Rejects signatures older than `toleranceSec`.
 */
export async function verifyWebhook(rawBody: string, header: string | null, secret: string, toleranceSec = 300): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${rawBody}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}
