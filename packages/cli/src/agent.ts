/**
 * Commands for coding agents: `nummo init --agent` makes an organization with
 * no account, and `nummo claim` prints the link a person opens to own it. An
 * agent's output ends up in a chat log, so neither ever prints a secret.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type Credentials, credentialsPath, readCredentials, writeCredentials } from "./credentials.ts";
import { CONFIG_TEMPLATE } from "./template.ts";

export async function post<T>(url: string, init: { key?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(init.key ? { authorization: `Bearer ${init.key}` } : {}) },
      body: JSON.stringify(init.body ?? {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(`cannot reach ${new URL(url).origin}: ${(e as Error).message}`);
  }
  const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!res.ok) throw new Error(json?.error ? `${json.error.message} (${json.error.code})` : `HTTP ${res.status} from ${url}`);
  return json as T;
}

export async function initAgent(opts: { apiUrl: string; name: string; configPath: string; envFile?: string; force: boolean }) {
  // Everything that could stop us comes before the request: a second organization would be left behind.
  if (process.env.NUMMO_SECRET_KEY) throw new Error("NUMMO_SECRET_KEY is already set, so this project has a key; run `nummo init` for the config alone");
  const stored = readCredentials();
  if (stored) {
    throw new Error(
      `already logged in to ${stored.apiUrl}; use that key, or run \`nummo logout\` first${stored.claimToken ? " (and `nummo claim` before that: the key is the way back to an organization nobody has claimed)" : ""}`,
    );
  }
  const env = opts.envFile && existsSync(opts.envFile) ? readFileSync(opts.envFile, "utf8") : "";
  if (/^\s*(export\s+)?NUMMO_(SECRET_KEY|API_URL)\s*=/m.test(env)) throw new Error(`${opts.envFile} already sets NUMMO_SECRET_KEY or NUMMO_API_URL`);

  const p = await post<{ orgId: string; name: string; secretKey: string; claimToken: string }>(`${opts.apiUrl}/agent/provision`, { body: { name: opts.name } });
  const creds: Credentials = { apiUrl: opts.apiUrl, secretKey: p.secretKey, claimToken: p.claimToken };
  writeCredentials(creds);
  console.log(`Created "${p.name}" (${p.orgId}) on ${opts.apiUrl}, test environment. Key saved to ${credentialsPath()}.`);

  if (opts.envFile) {
    writeFileSync(opts.envFile, `${env}${env && !env.endsWith("\n") ? "\n" : ""}NUMMO_SECRET_KEY=${p.secretKey}\nNUMMO_API_URL=${opts.apiUrl}\n`, { mode: 0o600 });
    console.log(`Added NUMMO_SECRET_KEY and NUMMO_API_URL to ${opts.envFile}. Make sure git ignores it.`);
  } else {
    console.log("Your app needs the key as NUMMO_SECRET_KEY; pass --env <file> to have it written there.");
  }

  if (existsSync(opts.configPath) && !opts.force) console.log(`Kept the existing ${opts.configPath}.`);
  else {
    writeFileSync(opts.configPath, CONFIG_TEMPLATE);
    console.log(`Wrote ${opts.configPath}.`);
  }
  console.log(`\nNext: edit the config, run \`nummo push\`, and follow ${opts.apiUrl}/skill.md.\nWhen a person should take over, run \`nummo claim\`.`);
}

export async function claim(apiUrl: string, key: string) {
  const r = await post<{ claimUrl: string; expiresAt: string }>(`${apiUrl}/agent/claim-link`, { key });
  console.log(`${r.claimUrl}\n\nThe person who opens this link, signs in and confirms becomes the owner. It works until ${r.expiresAt}. The key keeps working.`);
}
