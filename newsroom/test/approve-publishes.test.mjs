import assert from "node:assert/strict";
import test from "node:test";
import { runPipeline } from "../pipeline/run.mjs";
import worker from "../worker.mjs";
import { d1, sha256, strictFetch, tokenKey, bridgeEnv } from "./helpers.mjs";

const origin = "https://newsroom.example";
const SLUG = "fed-proposes-a-reporting-rule";
const DRAFT = {
  slug: SLUG, title: "Fed proposes a reporting rule", summary: "A new reporting rule for bank holding companies.", date: "2026-12-08",
  paragraphs: ["The Federal Reserve proposed a reporting rule for bank holding companies."],
  sources: [{ title: "Federal Register", url: "https://www.federalregister.gov/documents/example", text: "The Federal Reserve proposed a reporting rule for bank holding companies." }], updates: [],
  xCopy: "The Fed proposes a new reporting rule for bank holding companies.",
  draftXCopy: "The Fed proposes a new reporting rule for bank holding companies.", image: null,
};

// A newsroom with one saved, never-published draft (revision 1), an X connection and a site that is
// live at `state.liveRevision` (0 = page not deployed yet).
async function setup(t, overrides = {}, draft = DRAFT) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 0, ?)").run(SLUG, JSON.stringify(draft));
  DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES (?, 1, 'drafted', '{}', '2026-12-08', '2026-12-08')").run(SLUG);
  const env = {
    ...bridgeEnv,
    EDITOR_TOKEN: "shared", EDITOR_TOKENS: JSON.stringify({ josh: await sha256("josh-key"), maya: await sha256("maya-key") }),
    X_APPROVERS: "josh", X_CLIENT_ID: "client", X_CLIENT_SECRET: "secret", X_REFRESH_TOKEN: "initial", X_ACCOUNT_ID: "123",
    X_TOKEN_KEY: tokenKey(), GITHUB_PUBLISH_TOKEN: "gh", DB, CADENCE_JSON: JSON.stringify({ minGapMinutes: 0 }),
    SOURCES_JSON: "[]", LEAD_ACCOUNTS_JSON: "[]",
    MEDIA: { head: async () => ({}), get: async () => ({ arrayBuffer: async () => new ArrayBuffer(4), httpMetadata: { contentType: "image/png" } }) },
    ...overrides,
  };
  const state = { liveRevision: 0, github: 0, x: [] };
  strictFetch(t, async (url) => {
    if (url.startsWith(`https://deepclearance.com/dispatches/${SLUG}/`)) {
      return new Response(state.liveRevision ? `<meta name="dispatch-revision" content="${state.liveRevision}">` : "", { status: state.liveRevision ? 200 : 404 });
    }
    if (url.startsWith("https://api.github.com/")) { state.github++; return new Response(null, { status: 204 }); }
    if (url.startsWith("https://api.x.com/")) {
      state.x.push(url);
      if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "user", refresh_token: "next" });
      if (url.endsWith("/users/me")) return Response.json({ data: { id: "123" } });
      if (url.endsWith("/tweets")) return Response.json({ data: { id: "901" } }, { status: 201 });
    }
  });
  const api = (path, { key = "josh-key", method = "GET", body, headers = {} } = {}) => worker.fetch(new Request(`${origin}/api/editor/${path}`, {
    method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const tweets = () => state.x.filter((url) => url.endsWith("/tweets")).length;
  const rows = (sql) => DB.sql.prepare(sql).all();
  return { env, DB, state, api, tweets, rows };
}

test("Review X post shows an unpublished draft to a named approver", async (t) => {
  const { api, state } = await setup(t);
  const response = await api(`x/${SLUG}`);
  assert.equal(response.status, 200);
  const review = await response.json();
  assert.equal(review.revision, 1);
  assert.equal(review.published, false);
  assert.equal(review.siteProblem, null);
  assert.equal(review.canApprove, true);
  assert.equal(review.text, `${DRAFT.xCopy}\n\nhttps://deepclearance.com/dispatches/${SLUG}/`);
  assert.deepEqual(state.x, []);
});

test("approving a draft publishes the website edition and schedules the X post; the cron sends it once the page is live", async (t) => {
  const { env, api, state, tweets, rows } = await setup(t);
  const review = await (await api(`x/${SLUG}`)).json();
  const response = await api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text: review.text, decision: "approve", note: "good" } });
  assert.equal(response.status, 200);
  const outcome = await response.json();
  assert.equal(outcome.status, "scheduled");
  assert.match(outcome.reason, /website edition to go live/);
  assert.equal(outcome.website.revision, 2);
  assert.equal(outcome.website.deployment.queued, true);

  const editions = rows(`SELECT revision, published, content FROM editions WHERE slug = '${SLUG}' ORDER BY revision`);
  assert.deepEqual(editions.map((e) => [e.revision, e.published]), [[1, 0], [2, 1]]);
  assert.equal(editions[1].content, editions[0].content, "the approved revision is what the website publishes");
  assert.equal(state.github, 1, "a site deploy was requested");
  assert.equal(rows("SELECT status FROM pipeline_items")[0].status, "published_manual");

  const ledger = rows("SELECT kind, revision, actor, decision, outcome, text FROM approvals ORDER BY id");
  assert.deepEqual(ledger.map((r) => [r.kind, r.revision, r.actor, r.decision]), [["site_publish", 2, "josh", "approved"], ["x_post", 2, "josh", "approved"]]);
  assert.equal(ledger[1].outcome, "scheduled");
  assert.equal(ledger[1].text, review.text);
  assert.deepEqual(rows("SELECT slug, revision FROM scheduled_posts").map((r) => ({ ...r })), [{ slug: SLUG, revision: 2 }]);
  assert.deepEqual(state.x, [], "nothing reaches X before the page is live");

  const waiting = await runPipeline(env);
  assert.deepEqual(waiting.scheduled, { slug: SLUG, status: "waiting-for-site" });
  assert.equal(rows("SELECT COUNT(*) AS n FROM scheduled_posts")[0].n, 1, "the approval waits instead of lapsing");
  assert.equal(tweets(), 0);

  state.liveRevision = 2;
  const sent = await runPipeline(env);
  assert.deepEqual(sent.scheduled, { slug: SLUG, status: "posted" });
  assert.equal(tweets(), 1);
  assert.equal(rows("SELECT outcome, post_id FROM approvals WHERE kind = 'x_post'")[0].post_id, "901");
  assert.equal(rows("SELECT COUNT(*) AS n FROM scheduled_posts")[0].n, 0);
  assert.equal((await (await api(`x/${SLUG}`)).json()).postUrl, "https://x.com/i/web/status/901");
});

test("an approved post lapses only when a newer published edition replaces it", async (t) => {
  const { env, api, DB, tweets, rows, state } = await setup(t);
  const review = await (await api(`x/${SLUG}`)).json();
  await api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text: review.text, decision: "approve" } });
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 3, 1, ?)").run(SLUG, JSON.stringify({ ...DRAFT, xCopy: "Changed." }));
  state.liveRevision = 3;
  assert.deepEqual((await runPipeline(env)).scheduled, { slug: SLUG, status: "lapsed" });
  assert.equal(tweets(), 0);
  assert.match(rows("SELECT outcome FROM approvals WHERE kind = 'x_post'")[0].outcome, /^lapsed/);
});

test("approving a published, live edition with the gate open still posts at once", async (t) => {
  const { api, DB, state, tweets } = await setup(t);
  DB.sql.prepare("UPDATE editions SET published = 1").run();
  state.liveRevision = 1;
  const review = await (await api(`x/${SLUG}`)).json();
  const outcome = await (await api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text: review.text, decision: "approve" } })).json();
  assert.equal(outcome.postUrl, "https://x.com/i/web/status/901");
  assert.equal(outcome.website, null);
  assert.equal(state.github, 0, "no second site publish");
  assert.equal(tweets(), 1);
});

test("rejecting a draft is recorded and publishes nothing", async (t) => {
  const { api, state, rows } = await setup(t);
  const review = await (await api(`x/${SLUG}`)).json();
  const outcome = await (await api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text: review.text, decision: "reject", note: "thin" } })).json();
  assert.equal(outcome.decision, "rejected");
  assert.deepEqual(rows("SELECT kind, decision, revision FROM approvals").map((r) => ({ ...r })), [{ kind: "x_post", decision: "rejected", revision: 1 }]);
  assert.equal(rows("SELECT COUNT(*) AS n FROM editions WHERE published = 1")[0].n, 0);
  assert.equal(state.github, 0);
  assert.deepEqual(state.x, []);
});

test("the shared key and unlisted editors cannot approve a draft, and nothing is published", async (t) => {
  const { api, state, rows } = await setup(t);
  const text = (await (await api(`x/${SLUG}`)).json()).text;
  for (const key of ["shared", "maya-key"]) {
    assert.equal((await (await api(`x/${SLUG}`, { key })).json()).canApprove, false);
    assert.equal((await api(`x/${SLUG}`, { key, method: "POST", body: { revision: 1, text, decision: "approve" } })).status, 403);
  }
  assert.equal(rows("SELECT COUNT(*) AS n FROM editions WHERE published = 1")[0].n, 0);
  assert.equal(rows("SELECT COUNT(*) AS n FROM approvals")[0].n, 0);
  assert.equal(state.github, 0);
  assert.deepEqual(state.x, []);
});

test("approval applies the website content checks, and the kill switch refuses before publishing", async (t) => {
  const { api, state, rows } = await setup(t, {}, { ...DRAFT, sources: [] });
  const review = await (await api(`x/${SLUG}`)).json();
  assert.match(review.siteProblem, /valid sources/);
  const refused = await api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text: review.text, decision: "approve" } });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /valid sources/);

  const second = await setup(t, { POSTING_KILL_SWITCH: "on" });
  const text = (await (await second.api(`x/${SLUG}`)).json()).text;
  assert.equal((await second.api(`x/${SLUG}`, { method: "POST", body: { revision: 1, text, decision: "approve" } })).status, 409);
  for (const env of [{ rows, state }, second]) {
    assert.equal(env.rows("SELECT COUNT(*) AS n FROM editions WHERE published = 1")[0].n, 0);
    assert.equal(env.rows("SELECT COUNT(*) AS n FROM approvals")[0].n, 0);
    assert.equal(env.state.github, 0);
    assert.deepEqual(env.state.x, []);
  }
});

test("the draft preview still cannot approve or post, and queue stays the mode", async (t) => {
  const { env, api, state, rows } = await setup(t, { POSTING_MODE: "auto" });
  assert.equal((await api(`x-draft-preview/${SLUG}`)).status, 200);
  assert.equal((await api(`x-draft-preview/${SLUG}`, { method: "POST", body: { revision: 1, decision: "approve" } })).status, 404);
  assert.equal((await (await api("pipeline")).json()).mode, "queue");
  const report = await runPipeline(env);
  assert.equal(report.mode, "queue");
  assert.equal(report.auto, undefined, "automatic publishing does not run");
  assert.equal(rows("SELECT COUNT(*) AS n FROM editions WHERE published = 1")[0].n, 0);
  assert.equal(rows("SELECT COUNT(*) AS n FROM approvals")[0].n, 0);
  assert.equal(state.github, 0);
  assert.deepEqual(state.x, []);
});

test("sign-in issues an HttpOnly session cookie that survives Connect X; only its hash is stored; sign-out ends it", async (t) => {
  const { env, api, DB, tweets } = await setup(t);
  const signIn = await api("session", { method: "POST" });
  assert.equal(signIn.status, 200);
  const setCookie = signIn.headers.get("set-cookie");
  assert.match(setCookie, /^__Host-dc_session=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/);
  const session = setCookie.split(";")[0];
  const raw = session.split("=")[1];
  assert.ok(!JSON.stringify(DB.sql.prepare("SELECT * FROM editor_sessions").all()).includes(raw));
  assert.equal(DB.sql.prepare("SELECT token_hash FROM editor_sessions").get().token_hash, await sha256(raw));

  const withCookie = (path, init = {}) => api(path, { key: null, ...init, headers: { cookie: session, ...init.headers } });
  assert.deepEqual(await (await withCookie("whoami")).json(), { user: "josh", method: "editor-key", via: "session" });
  assert.equal((await withCookie("session", { method: "POST", headers: { origin } })).status, 401, "a session cannot mint a new one");
  assert.equal((await withCookie("x-connect", { method: "POST" })).status, 403, "cookie writes need the newsroom origin");

  // Connect X with the cookie alone, then land back from X with both cookies, still signed in.
  const started = await withCookie("x-connect", { method: "POST", headers: { origin } });
  assert.equal(started.status, 200);
  const oauthCookie = started.headers.get("set-cookie").split(";")[0];
  const back = await worker.fetch(new Request(`${origin}/oauth/x/callback?error=access_denied&state=${new URL((await started.json()).authorizeUrl).searchParams.get("state")}`,
    { headers: { cookie: `${session}; ${oauthCookie}` } }), env);
  assert.equal(back.headers.get("location"), "/?x_error=denied");
  assert.equal((await withCookie("whoami")).status, 200, "still signed in after the X round trip");
  assert.equal(tweets(), 0, "connecting never posts");

  const signOut = await withCookie("session", { method: "DELETE", headers: { origin } });
  assert.match(signOut.headers.get("set-cookie"), /^__Host-dc_session=; .*Max-Age=0$/);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM editor_sessions").get().n, 0);
  assert.equal((await withCookie("whoami")).status, 401);

  const shared = (await api("session", { key: "shared", method: "POST" })).headers.get("set-cookie").split(";")[0];
  const text = (await (await api(`x/${SLUG}`)).json()).text;
  assert.equal((await api(`x/${SLUG}`, { key: null, method: "POST", headers: { cookie: shared, origin },
    body: { revision: 1, text, decision: "approve" } })).status, 403, "a shared-key session still cannot approve");
});
