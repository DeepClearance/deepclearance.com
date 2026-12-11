import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.mjs";
import { d1, sha256, strictFetch, tokenKey, bridgeEnv } from "./helpers.mjs";

const origin = "https://newsroom.example";
const SECRETS = ["x-client-secret", "code-from-x", "access-from-x", "refresh-from-x"];

// A newsroom that has never been authorized: no X_REFRESH_TOKEN seed, no x_token row.
async function setup(t, overrides = {}) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = {
    ...bridgeEnv,
    EDITOR_TOKEN: "shared", EDITOR_TOKENS: JSON.stringify({ josh: await sha256("josh-key"), maya: await sha256("maya-key") }),
    X_APPROVERS: "josh", X_CLIENT_ID: "dc-client", X_CLIENT_SECRET: "x-client-secret", X_TOKEN_KEY: tokenKey(),
    DB, CADENCE_JSON: JSON.stringify({ minGapMinutes: 0 }),
    MEDIA: { get: async () => null },
    ...overrides,
  };
  const x = { token: [], me: [], tweets: 0, account: { id: "123", username: "deepclearance" }, exchangeOk: true };
  strictFetch(t, async (url, init) => {
    if (url.startsWith("https://deepclearance.com/")) return new Response('<meta name="dispatch-revision" content="1">');
    if (url === "https://api.x.com/2/oauth2/token") {
      x.token.push({ auth: init.headers.authorization, body: Object.fromEntries(init.body) });
      if (!x.exchangeOk) return Response.json(x.exchangeBody ?? { error: "invalid_request" }, { status: x.exchangeStatus ?? 400 });
      const rotated = init.body.get("grant_type") === "refresh_token";
      return Response.json({ access_token: rotated ? "access-rotated" : "access-from-x", refresh_token: rotated ? `rotated-${x.token.length}` : "refresh-from-x" });
    }
    if (url === "https://api.x.com/2/users/me") {
      x.me.push(init.headers.authorization);
      return Response.json({ data: x.account });
    }
    if (url === "https://api.x.com/2/tweets") {
      x.tweets++;
      return Response.json({ data: { id: "999" } }, { status: 201 });
    }
  });
  const api = (path, { key = "josh-key", method = "GET", body } = {}) => worker.fetch(new Request(`${origin}/api/editor/${path}`, {
    method, headers: key ? { authorization: `Bearer ${key}` } : {}, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const start = async (key = "josh-key") => {
    const response = await api("x-connect", { key, method: "POST" });
    const cookie = (response.headers.get("set-cookie") || "").split(";")[0];
    return { response, cookie, ...(response.ok ? await response.json() : {}) };
  };
  const callback = (query, cookie) => worker.fetch(new Request(`${origin}/oauth/x/callback?${new URLSearchParams(query)}`,
    { headers: cookie ? { cookie } : {} }), env);
  const dump = () => JSON.stringify(["x_token", "x_connection", "x_oauth_state"].map((table) => DB.sql.prepare(`SELECT * FROM ${table}`).all()));
  return { env, DB, x, api, start, callback, dump };
}

const noSecrets = (text) => { for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`); };

test("connect start needs a signed-in named approver", async (t) => {
  const { api, DB } = await setup(t);
  assert.equal((await api("x-connect", { key: null, method: "POST" })).status, 401);
  assert.equal((await api("x-connect", { key: "wrong", method: "POST" })).status, 401);
  assert.equal((await api("x-connect", { key: "shared", method: "POST" })).status, 403);
  assert.equal((await api("x-connect", { key: "maya-key", method: "POST" })).status, 403);
  assert.equal((await api("x-connection", { key: null })).status, 401);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_oauth_state").get().n, 0);
});

test("connect start refuses when the X app credentials are missing", async (t) => {
  const { api } = await setup(t, { X_CLIENT_SECRET: undefined });
  const response = await api("x-connect", { method: "POST" });
  assert.equal(response.status, 409);
});

test("authenticated start redirects to X OAuth 2.0 with PKCE S256, state and the Pagehive scopes", async (t) => {
  const { start, DB, dump } = await setup(t);
  const { response, cookie, authorizeUrl, redirectUri } = await start();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("set-cookie"), /^__Host-dc_x_oauth=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
  const url = new URL(authorizeUrl);
  assert.equal(url.origin + url.pathname, "https://x.com/i/oauth2/authorize");
  const q = url.searchParams;
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("client_id"), "dc-client");
  assert.equal(q.get("redirect_uri"), "https://newsroom.example/oauth/x/callback");
  assert.equal(redirectUri, q.get("redirect_uri"));
  assert.deepEqual(q.get("scope").split(" ").sort(), ["media.write", "offline.access", "tweet.read", "tweet.write", "users.read"]);
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.match(q.get("code_challenge"), /^[\w-]{43}$/);
  assert.match(q.get("state"), /^[\w-]{43}$/);
  const row = DB.sql.prepare("SELECT * FROM x_oauth_state").get();
  assert.equal(row.editor, "josh");
  assert.equal(row.state_hash, await sha256(q.get("state")));
  assert.ok(row.expires_at > Date.now() && row.expires_at <= Date.now() + 600_000);
  assert.ok(!dump().includes(q.get("state")) && !dump().includes(cookie.split("=")[1]), "state and browser nonce are stored hashed");
});

test("callback rejects missing, wrong, expired and reused state, and stores nothing", async (t) => {
  const { start, callback, DB, x, dump } = await setup(t);
  const outcome = (response) => new URL(response.headers.get("location"), origin).search;

  assert.equal(outcome(await callback({ code: "code-from-x" })), "?x_error=state");
  assert.equal(outcome(await callback({ code: "code-from-x", state: "forged" })), "?x_error=state");

  const expired = await start();
  DB.sql.prepare("UPDATE x_oauth_state SET expires_at = ?").run(Date.now() - 1);
  assert.equal(outcome(await callback({ code: "code-from-x", state: new URL(expired.authorizeUrl).searchParams.get("state") }, expired.cookie)), "?x_error=expired");

  const otherBrowser = await start();
  assert.equal(outcome(await callback({ code: "code-from-x", state: new URL(otherBrowser.authorizeUrl).searchParams.get("state") })), "?x_error=browser");

  const denied = await start();
  assert.equal(outcome(await callback({ error: "access_denied", state: new URL(denied.authorizeUrl).searchParams.get("state") }, denied.cookie)), "?x_error=denied");

  const once = await start();
  const state = new URL(once.authorizeUrl).searchParams.get("state");
  x.exchangeOk = false;
  assert.equal(outcome(await callback({ code: "code-from-x", state }, once.cookie)), "?x_error=exchange");
  x.exchangeOk = true;
  assert.equal(outcome(await callback({ code: "code-from-x", state }, once.cookie)), "?x_error=state", "state is single-use");

  assert.equal(x.token.length, 1);
  assert.equal(x.tweets, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_token").get().n, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_connection").get().n, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_oauth_state").get().n, 0);
  noSecrets(dump());
});

test("a successful callback exchanges the code with PKCE and Basic auth, seals the token, and never posts", async (t) => {
  const { start, callback, api, DB, x, dump } = await setup(t);
  const before = await (await api("x-connection")).json();
  assert.equal(before.connected, false);
  assert.equal(before.canConnect, true);

  const { authorizeUrl, cookie } = await start();
  const state = new URL(authorizeUrl).searchParams.get("state");
  const response = await callback({ code: "code-from-x", state }, cookie);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/?x=connected");
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  noSecrets(JSON.stringify([...response.headers]) + await response.text());

  assert.equal(x.token.length, 1);
  const [exchange] = x.token;
  assert.equal(exchange.auth, "Basic " + btoa("dc-client:x-client-secret"));
  assert.equal(exchange.body.grant_type, "authorization_code");
  assert.equal(exchange.body.code, "code-from-x");
  assert.equal(exchange.body.redirect_uri, "https://newsroom.example/oauth/x/callback");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exchange.body.code_verifier))).toString("base64url");
  assert.equal(challenge, new URL(authorizeUrl).searchParams.get("code_challenge"));
  assert.deepEqual(x.me, ["Bearer access-from-x"]);
  assert.equal(x.tweets, 0);

  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM x_token").get().n, 1);
  assert.deepEqual({ ...DB.sql.prepare("SELECT account_id, username, connected_by FROM x_connection").get() },
    { account_id: "123", username: "deepclearance", connected_by: "josh" });
  noSecrets(dump());
  assert.ok(!dump().includes(exchange.body.code_verifier), "PKCE verifier is never stored in plain text");

  const status = await api("x-connection");
  const text = await status.text();
  noSecrets(text);
  assert.deepEqual((({ connected, source, accountId, username, connectedBy }) => ({ connected, source, accountId, username, connectedBy }))(JSON.parse(text)),
    { connected: true, source: "newsroom", accountId: "123", username: "deepclearance", connectedBy: "josh" });
});

test("after Connect X, approved posts refresh from the sealed token without any X_REFRESH_TOKEN or X_ACCOUNT_ID secret", async (t) => {
  const { env, start, callback, api, DB, x } = await setup(t);
  const { authorizeUrl, cookie } = await start();
  await callback({ code: "code-from-x", state: new URL(authorizeUrl).searchParams.get("state") }, cookie);
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES ('first-dispatch', 1, 1, ?)")
    .run(JSON.stringify({ slug: "first-dispatch", xCopy: "Federal Register notice: the agency proposes a new reporting rule." }));
  assert.equal(env.X_REFRESH_TOKEN, undefined);
  assert.equal(env.X_ACCOUNT_ID, undefined);
  const review = await (await api("x/first-dispatch")).json();
  assert.equal(review.configured, true);
  const posted = await api("x/first-dispatch", { method: "POST", body: { revision: 1, text: review.text, decision: "approve" } });
  assert.equal(posted.status, 200);
  assert.equal(x.token[1].body.grant_type, "refresh_token");
  assert.equal(x.token[1].body.refresh_token, "refresh-from-x");
  assert.equal(x.tweets, 1);
});

test("a different X account is rejected when X_ACCOUNT_ID is set, and the stored token is kept", async (t) => {
  const { start, callback, DB, x } = await setup(t, { X_ACCOUNT_ID: "123" });
  const first = await start();
  await callback({ code: "code-from-x", state: new URL(first.authorizeUrl).searchParams.get("state") }, first.cookie);
  const kept = { ...DB.sql.prepare("SELECT iv, ciphertext FROM x_token").get() };

  x.account = { id: "666", username: "someone-else" };
  const second = await start();
  const response = await callback({ code: "code-from-x", state: new URL(second.authorizeUrl).searchParams.get("state") }, second.cookie);
  assert.equal(response.headers.get("location"), "/?x_error=wrong-account");
  assert.deepEqual({ ...DB.sql.prepare("SELECT iv, ciphertext FROM x_token").get() }, kept);
  assert.equal(DB.sql.prepare("SELECT account_id FROM x_connection").get().account_id, "123");
  assert.equal(x.tweets, 0);
});

test("the legacy X_REFRESH_TOKEN seed still counts as connected", async (t) => {
  const { api } = await setup(t, { X_REFRESH_TOKEN: "legacy-refresh-value", X_ACCOUNT_ID: "123" });
  const status = await (await api("x-connection")).json();
  assert.equal(status.connected, true);
  assert.equal(status.source, "legacy-seed");
  assert.ok(!JSON.stringify(status).includes("legacy-refresh-value"));
});

test("connecting leaves queue mode on, and previews still cannot post", async (t) => {
  const { start, callback, api, DB, x } = await setup(t, { POSTING_MODE: "auto" });
  const { authorizeUrl, cookie } = await start();
  await callback({ code: "code-from-x", state: new URL(authorizeUrl).searchParams.get("state") }, cookie);
  const pipeline = await (await api("pipeline")).json();
  assert.equal(pipeline.mode, "queue", "POSTING_MODE=auto alone is not enough");
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES ('draft-only', 1, 0, ?)")
    .run(JSON.stringify({ slug: "draft-only", xCopy: "Draft." }));
  assert.equal((await api("x-draft-preview/draft-only")).status, 200);
  assert.equal((await api("x-draft-preview/draft-only", { method: "POST", body: { decision: "approve" } })).status, 404);
  assert.equal((await api("x/draft-only", { method: "POST", body: { revision: 1, text: "Draft.", decision: "approve" } })).status, 409);
  assert.equal(x.tweets, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM approvals").get().n, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM scheduled_posts").get().n, 0);
});

test("a failed code exchange records X's own error on x-connection, without secrets; success clears it", async (t) => {
  const { x, api, start, callback, dump } = await setup(t, { X_ACCOUNT_ID: "123" });
  assert.equal((await (await api("x-connection")).json()).lastError, null);

  const failed = await start();
  x.exchangeOk = false;
  x.exchangeStatus = 401;
  x.exchangeBody = { error: "invalid_client", error_description: "Client authentication failed.", access_token: "access-from-x" };
  await callback({ code: "code-from-x", state: new URL(failed.authorizeUrl).searchParams.get("state") }, failed.cookie);
  const { lastError } = await (await api("x-connection")).json();
  assert.deepEqual({ ...lastError, at: undefined }, { at: undefined, reason: "exchange", step: "token", status: 401,
    error: "invalid_client", description: "Client authentication failed." });
  assert.match(lastError.at, /^\d{4}-\d\d-\d\dT/);
  noSecrets(JSON.stringify(lastError));
  assert.equal((await api("x-connection", { key: null })).status, 401, "still behind sign-in");

  x.exchangeOk = true;
  const ok = await start();
  await callback({ code: "code-from-x", state: new URL(ok.authorizeUrl).searchParams.get("state") }, ok.cookie);
  assert.equal((await (await api("x-connection")).json()).lastError, null);
  noSecrets(dump());
});
