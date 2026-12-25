import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import * as config from "../../../packages/config/src/index.ts";

const source = readFileSync(new URL("../src/site/landing.tsx", import.meta.url), "utf8");

test("the sample config on the landing page passes validation", () => {
  const code = source.match(/const CONFIG_CODE = `([^`]+)`/)?.[1];
  expect(code).toBeDefined();
  const body = code!
    .replace(/^import \{([^}]+)\} from "@usenummo\/config";/, "const {$1} = config;")
    .replace("export default", "return");
  const built = new Function("config", body)(config);
  expect(built.plans.map((p: { id: string }) => p.id)).toEqual(["pro"]);
  expect(built.features.map((f: { id: string }) => f.id)).toContain("premium_message");
});
