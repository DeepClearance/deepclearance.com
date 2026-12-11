import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../worker.mjs";
import { d1, sha256, tokenKey } from "./helpers.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const vars = Object.fromEntries([...read("../wrangler.toml").split("[vars]")[1].split(/^\[/m)[0]
  .matchAll(/^([A-Z_]+)\s*=\s*"([^"]*)"/gm)].map(([, key, value]) => [key, value]));
const DEEP_CLEARANCE = "2112198438175531008";

test("the deployed approvers let maya connect X", async () => {
  const env = { ...vars, DB: d1("schema.sql", "x-schema.sql", "pipeline-schema.sql"), X_CLIENT_ID: "c", X_CLIENT_SECRET: "s",
    X_TOKEN_KEY: tokenKey(), EDITOR_TOKENS: JSON.stringify({ maya: await sha256("maya-key") }) };
  const response = await worker.fetch(new Request("https://n.example/api/editor/x-connect", {
    method: "POST", headers: { authorization: "Bearer maya-key" } }), env);
  assert.equal(response.status, 200);
  assert.match((await response.json()).authorizeUrl, /^https:\/\/x\.com\/i\/oauth2\/authorize\?/);
});

test("the deploy pins @deepclearance as a secret, never as a var that would clash with it", () => {
  assert.equal(vars.X_ACCOUNT_ID, undefined);
  const workflow = read("../../.github/workflows/newsroom.yml");
  assert.match(workflow, new RegExp(`X_ACCOUNT_ID: "${DEEP_CLEARANCE}"`));
  assert.match(workflow, /wrangler secret put "\$name"/);
  for (const name of ["BRIDGE_DEDUPE_URL", "BRIDGE_DEDUPE_SECRET", "DEDUPE_PEER_KEY"]) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
  }
});
