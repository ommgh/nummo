/** The client during outages: what fails open, what is queued, and what is never lost silently. */

import { afterEach, describe, expect, test, vi } from "vitest";
import { Nummo, NummoApiError, type NummoOptions, type QueuedEvent } from "../src/index.ts";

type Answer = () => Response | Promise<Response>;
const ok = (body: unknown = {}) => Response.json(body);
const refuse = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });
const down: Answer = () => Promise.reject(new TypeError("ECONNREFUSED"));

/** A client whose API is `state.answer`, recording each request body. */
function client(opts: Partial<NummoOptions> = {}) {
  const state = { answer: down };
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const dropped: { event: QueuedEvent; code: string }[] = [];
  const nummo = new Nummo({
    secretKey: "k",
    baseUrl: "http://nummo.test",
    onDrop: (event, reason) => dropped.push({ event, code: reason.code }),
    fetch: async (url, init) => {
      sent.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body ?? "{}")) });
      return state.answer();
    },
    ...opts,
  });
  return { nummo, state, sent, dropped };
}

/** Headers arrive, then the connection dies in the body. */
const cutOff: Answer = () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }));

afterEach(() => vi.unstubAllEnvs());

describe("a response body that never arrives", () => {
  test("is an outage: check fails open and track is queued", async () => {
    const { nummo, state } = client();
    state.answer = cutOff;
    expect(await nummo.check({ customerId: "c", featureId: "f" })).toMatchObject({ allowed: true, failedOpen: true });
    expect(await nummo.track({ customerId: "c", featureId: "f" })).toBeNull();
    expect(nummo.pending).toBe(1);
  });

  test("a stalled body runs into the timeout", async () => {
    const { nummo } = client({
      timeoutMs: 30,
      fetch: async (_url, init) => new Response(new ReadableStream({ start: (c) => init!.signal!.addEventListener("abort", () => c.error(init!.signal!.reason)) })),
    });
    expect(await nummo.check({ customerId: "c", featureId: "f" })).toMatchObject({ allowed: true, failedOpen: true });
  });
});

describe("token calls during an outage", () => {
  const usage = { input: 10, output: 5 };

  test("trackTokens is queued and resent with the same idempotency key and time", async () => {
    const { nummo, state, sent } = client();
    expect(await nummo.trackTokens({ customerId: "c", model: "m-1", usage })).toBeNull();
    state.answer = () => ok({ events: [] });
    await nummo.flush();
    expect(nummo.pending).toBe(0);
    expect(sent.map((s) => s.path)).toEqual(["/v1/track/tokens", "/v1/track/tokens"]);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    expect(sent[1]!.body).toMatchObject({ usage: { input: "10", output: "5" }, idempotencyKey: expect.any(String), occurredAt: expect.any(String) });
  });

  test("checkTokens fails open, unless the model or one of its features is in failClosed", async () => {
    const p = { customerId: "c", model: "Claude Opus-5.5", usage };
    expect(await client().nummo.checkTokens(p)).toMatchObject({ allowed: true, failedOpen: true, model: p.model, featureId: "claude_opus_5_5_output" });
    for (const name of [p.model, "claude_opus_5_5_input"]) {
      expect(await client({ failClosed: [name] }).nummo.checkTokens(p)).toMatchObject({ allowed: false, failedOpen: true });
    }
  });

  test("definite answers still throw", async () => {
    const { nummo, state } = client();
    state.answer = () => refuse(404, "model_not_found");
    await expect(nummo.trackTokens({ customerId: "c", model: "x", usage })).rejects.toMatchObject({ code: "model_not_found" });
    await expect(nummo.checkTokens({ customerId: "c", model: "x", usage })).rejects.toBeInstanceOf(NummoApiError);
    expect(nummo.pending).toBe(0);
  });
});

describe("the API address", () => {
  test("must be given in production, and defaults to localhost elsewhere", () => {
    vi.stubEnv("NUMMO_API_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => new Nummo({ secretKey: "k" })).toThrow(/NUMMO_API_URL/);
    expect(() => new Nummo({ secretKey: "k", baseUrl: "https://api.example.com" })).not.toThrow();
    vi.stubEnv("NODE_ENV", "development");
    expect(() => new Nummo({ secretKey: "k" })).not.toThrow();
  });
});

describe("the queue", () => {
  const track = (nummo: Nummo, idempotencyKey: string, more = {}) => nummo.track({ customerId: "c", featureId: "f", idempotencyKey, ...more });

  test("keeps everything when the secret key is refused, and sends it once the key works", async () => {
    const { nummo, state, sent, dropped } = client();
    for (const k of ["a", "b"]) await track(nummo, k);
    for (const status of [401, 403]) {
      state.answer = () => refuse(status, status === 401 ? "unauthorized" : "forbidden");
      await nummo.flush();
      expect(nummo.pending).toBe(2);
    }
    expect(dropped).toEqual([]);
    state.answer = () => ok();
    sent.length = 0;
    await nummo.flush();
    expect(sent.map((s) => s.body.idempotencyKey)).toEqual(["a", "b"]);
    expect(nummo.pending).toBe(0);
  });

  test("reports an event the API refuses, and goes on with the rest", async () => {
    const { nummo, state, dropped } = client();
    await track(nummo, "bad", { keyId: "ck_1" });
    await track(nummo, "good");
    const answers = [refuse(403, "budget_exceeded"), ok()];
    state.answer = () => answers.shift()!;
    await nummo.flush();
    expect(nummo.pending).toBe(0);
    expect(dropped).toMatchObject([{ code: "budget_exceeded", event: { kind: "track", params: { idempotencyKey: "bad", keyId: "ck_1" } } }]);
  });

  test("overflow drops the oldest event and says so", async () => {
    const { nummo, dropped } = client({ maxQueue: 2 });
    for (const k of ["a", "b", "c"]) await track(nummo, k);
    expect(nummo.pending).toBe(2);
    expect(dropped.map((d) => [d.event.params.idempotencyKey, d.code])).toEqual([["a", "queue_full"]]);
  });

  test("overflow during a flush loses only the event it reports", async () => {
    const { nummo, state, sent, dropped } = client({ maxQueue: 2 });
    await track(nummo, "a");
    await track(nummo, "b");
    sent.length = 0;
    let release!: (r: Response) => void;
    state.answer = () => new Promise<Response>((r) => (release = r));
    const flushing = nummo.flush();
    await vi.waitFor(() => expect(sent).toHaveLength(1)); // "a" is on its way
    state.answer = down;
    await track(nummo, "c"); // no room: "b" makes way, not "a", which may be recorded already
    state.answer = () => ok();
    release(ok());
    await flushing;
    expect(dropped.map((d) => d.event.params.idempotencyKey)).toEqual(["b"]);
    expect(sent.map((s) => s.body.idempotencyKey)).toEqual(["a", "c", "c"]);
    expect(nummo.pending).toBe(0);
  });

  test("an onDrop that throws does not stop the queue", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const { nummo, state } = client({
      onDrop: () => {
        throw new Error("boom");
      },
    });
    await track(nummo, "a");
    state.answer = () => refuse(400, "invalid_request");
    await nummo.flush();
    expect(nummo.pending).toBe(0);
    quiet.mockRestore();
  });
});

describe("spend keys during an outage", () => {
  const key = "nummo_ck_test_abc";

  test("are refused, even for a customer the app named", async () => {
    const { nummo, dropped } = client();
    expect(await nummo.check({ customerId: "c", featureId: "f", key, sendEvent: true })).toMatchObject({ allowed: false });
    expect(await nummo.checkTokens({ customerId: "c", model: "m", usage: { input: 1 }, keyId: "ck_1" })).toMatchObject({ allowed: false });
    expect([nummo.pending, dropped.length]).toEqual([0, 0]);
    const gate = nummo.paywall({ featureId: "f", identify: () => "c" });
    for (const [name, value] of [["authorization", `Bearer ${key}`], ["x-api-key", key], ["sign-in-with-x", "e30="]] as const) {
      const r = await gate.check(new Request("http://app/x", { headers: { [name]: value } }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect([r.response.status, r.response.headers.get("retry-after")]).toEqual([503, "5"]);
    }
    expect(await gate.check(new Request("http://app/x"))).toMatchObject({ ok: true, failedOpen: true });
  });

  test("the credit store answers 503 and says not to pay again", async () => {
    const res = await client().nummo.creditStore({ featureId: "credits" }).fetch(new Request("http://app/credits", { method: "POST", headers: { "payment-signature": "x" } }));
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toMatch(/do not pay again/);
  });
});

test("only payments, spend keys and sign-ins are forwarded, never the app's own credentials", async () => {
  const { nummo, state, sent } = client();
  state.answer = () => ok({ status: "allowed", customerId: "c", event: null, headers: {} });
  const seen = async (headers: Record<string, string>) => {
    await nummo.paywall({ featureId: "f" }).check(new Request("http://app/x", { headers }));
    return (sent.at(-1)!.body.request as { headers: unknown }).headers;
  };
  expect(await seen({ authorization: "Bearer app-secret", "x-api-key": "sk-app", cookie: "s=1" })).toEqual({});
  expect(await seen({ authorization: "nummo_ck_test_abc" })).toEqual({});
  expect(await seen({ authorization: "Bearer nummo_ck_test_abc" })).toEqual({ authorization: "Bearer nummo_ck_test_abc" });
  expect(await seen({ authorization: "Payment abc", "x-api-key": "nummo_ck_test_abc", "sign-in-with-x": "e30=" })).toEqual({
    authorization: "Payment abc",
    "x-api-key": "nummo_ck_test_abc",
    "sign-in-with-x": "e30=",
  });
});
