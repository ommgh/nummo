import { describe, expect, test } from "vitest";
import { usdc } from "../src/index.ts";
import { discovery, type DiscoveryOptions } from "../src/discovery.ts";

const options: DiscoveryOptions = {
  baseUrl: "https://api.example.com/",
  title: "Example AI",
  description: "Answers and pictures.",
  categories: ["compute"],
  homepage: "https://example.com/docs",
  payPerUse: [
    { feature: "message", price: usdc("0.01") },
    { feature: "token", price: "2500", per: 1000 },
  ],
  topUps: [{ feature: "credits", price: usdc("1"), per: 100, min: usdc("5"), max: usdc("500") }],
  routes: [
    { method: "POST", path: "/chat", summary: "Ask a question", featureId: "message", request: { type: "object" }, response: { type: "object" } },
    { method: "POST", path: "/complete", summary: "Complete a prompt", featureId: "token", value: "varies" },
    { method: "POST", path: "/credits", summary: "Buy credits", topUp: "credits" },
    { method: "GET", path: "/jobs/:id", summary: "Read a job" },
  ],
};

type Operation = { "x-payment-info"?: { offers: Record<string, unknown>[] }; responses: Record<string, unknown>; parameters?: unknown[] };
const operation = (o: DiscoveryOptions, path: string, method: string) => discovery(o).openapi.paths[path]![method] as Operation;

describe("discovery", () => {
  test("prices each route in the draft's format, and nothing outside it", () => {
    const { openapi } = discovery(options);
    expect(openapi).toMatchObject({
      openapi: "3.1.0",
      info: { title: "Example AI", version: "1.0.0" },
      "x-service-info": { categories: ["compute"], docs: { homepage: "https://example.com/docs", llms: "https://api.example.com/llms.txt" } },
    });
    expect(operation(options, "/chat", "post")["x-payment-info"]).toEqual({
      offers: [{ intent: "charge", method: "solana", amount: "10000", currency: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", description: "0.01 USDC per request" }],
    });
    for (const path of ["/complete", "/credits"]) expect(operation(options, path, "post")["x-payment-info"]!.offers[0]!.amount).toBeNull();
    expect(operation(options, "/credits", "post")["x-payment-info"]!.offers[0]!.description).toBe("You choose the amount, from 5 to 500 USDC; 1 USDC buys 100 credits");
    // Every paid operation declares its 402, and only those.
    for (const [path, ops] of Object.entries(openapi.paths)) {
      for (const op of Object.values(ops) as Operation[]) expect("402" in op.responses, path).toBe("x-payment-info" in op);
    }
    expect(operation(options, "/jobs/{id}", "get")).toMatchObject({ parameters: [{ name: "id", in: "path", required: true }] });
    JSON.stringify(openapi); // no bigint left in it
  });

  test("rounds a price up to a base unit, as nummo charges it", () => {
    const amount = (value: string | number) =>
      operation({ ...options, routes: [{ method: "POST", path: "/x", summary: "x", featureId: "token", value }] }, "/x", "post")["x-payment-info"]!.offers[0]!.amount;
    expect(amount(1000)).toBe("2500");
    expect(amount(1)).toBe("3"); // 2.5
    expect(amount("0.1")).toBe("1"); // 0.25
  });

  test("devnet names devnet USDC", () => {
    expect(operation({ ...options, network: "devnet" }, "/chat", "post")["x-payment-info"]!.offers[0]!.currency).toBe("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  });

  test("refuses a route whose price is missing instead of calling it free", () => {
    const route = (r: object) => () => discovery({ ...options, routes: [{ method: "POST", path: "/x", summary: "x", ...r }] });
    expect(route({ featureId: "nope" })).toThrow("no price in payPerUse");
    expect(route({ topUp: "nope" })).toThrow("no price in topUps");
    expect(route({ topUp: "credits", featureId: "message" })).toThrow("both");
    expect(() => discovery({ ...options, routes: [] })).toThrow("at least one");
    expect(() => discovery({ ...options, routes: [options.routes[0]!, options.routes[0]!] })).toThrow("twice");
  });

  test("llms.txt lists each route with its price", () => {
    const { llmsTxt } = discovery(options);
    expect(llmsTxt).toContain("# Example AI\n\n> Answers and pictures.");
    expect(llmsTxt).toContain("- `POST https://api.example.com/chat`: Ask a question. 0.01 USDC per request.");
    expect(llmsTxt).toContain("- `GET https://api.example.com/jobs/{id}`: Read a job. Free.");
  });
});
