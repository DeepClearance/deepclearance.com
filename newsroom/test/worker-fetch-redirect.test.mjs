import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import worker from "../worker.mjs";
import { d1, sha256, tokenKey, bridgeEnv } from "./helpers.mjs";

// Cloudflare Workers reject fetch's redirect: "error" unless the fetch_redirect_error flag is on.
// This newsroom does not set it, so such a call throws before the request is sent. Node accepts it,
// so the mocked tests never noticed: on 2026-12-11 every Connect X attempt failed this way.
test("no Worker source uses redirect: \"error\"", () => {
  const root = new URL("../", import.meta.url);
  const files = ["", "lib/", "pipeline/"].flatMap((dir) => readdirSync(new URL(dir, root)).filter((f) => f.endsWith(".mjs")).map((f) => dir + f));
  const bad = files.filter((f) => readFileSync(new URL(f, root), "utf8").includes('redirect: "error"'));
  assert.deepEqual(bad, []);
});

// The token exchange as workerd runs it: redirect "error" is refused before sending.
function workerdFetch(t, reply) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, redirect: init.redirect });
    if (init.redirect === "error") throw new TypeError('Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.');
    if (url === "https://api.x.com/2/oauth2/token") return reply();
    if (url === "https://api.x.com/2/users/me") return Response.json({ data: { id: "123", username: "deepclearance" } });
    throw new Error(`Unexpected network call in test: ${url}`);
  });
  return calls;
}

async function connect(t, reply) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = { ...bridgeEnv, EDITOR_TOKENS: JSON.stringify({ maya: await sha256("maya-key") }), X_APPROVERS: "maya",
    X_CLIENT_ID: "dc-client", X_CLIENT_SECRET: "x-client-secret", X_TOKEN_KEY: tokenKey(), X_ACCOUNT_ID: "123", DB };
  const calls = workerdFetch(t, reply);
  const start = await worker.fetch(new Request("https://newsroom.example/api/editor/x-connect", { method: "POST", headers: { authorization: "Bearer maya-key" } }), env);
  const cookie = start.headers.get("set-cookie").split(";")[0];
  const state = new URL((await start.json()).authorizeUrl).searchParams.get("state");
  const back = await worker.fetch(new Request(`https://newsroom.example/oauth/x/callback?code=code-from-x&state=${state}`, { headers: { cookie } }), env);
  const status = await (await worker.fetch(new Request("https://newsroom.example/api/editor/x-connection", { headers: { authorization: "Bearer maya-key" } }), env)).json();
  return { outcome: new URL(back.headers.get("location"), "https://newsroom.example").search, status, calls, DB };
}

test("Connect X completes the code exchange under the Workers fetch rules", async (t) => {
  const { outcome, status, calls, DB } = await connect(t, () => Response.json({ access_token: "a", refresh_token: "r" }));
  assert.equal(outcome, "?x=connected");
  assert.equal(status.source, "newsroom");
  assert.equal(status.username, "deepclearance");
  assert.equal(status.lastError, null);
  assert.ok(calls.every((c) => c.redirect !== "error"));
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_token").get().n, 1);
});

test("when the request to X itself fails, lastError says why", async (t) => {
  const { outcome, status } = await connect(t, () => { throw new TypeError("Network connection lost."); });
  assert.equal(outcome, "?x_error=exchange");
  assert.match(status.lastError.description, /The request to X failed: TypeError: Network connection lost\./);
});
