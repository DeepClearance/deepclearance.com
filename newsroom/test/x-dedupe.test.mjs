import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { fingerprint, sameRecord } from "../lib/x-dedupe.mjs";
import { dispatchScheduled } from "../lib/x-publish.mjs";
import worker from "../worker.mjs";
import { bridgeEnv, d1, sha256, strictFetch, tokenKey } from "./helpers.mjs";

const copy = "A Russian strike on central Kryvyi Rih killed two people, including a seven-year-old boy.";

// A newsroom with one published, live Dispatch and a fake X. bridge(body) decides what The Bridge says.
async function setup(t, { bridge = () => Response.json({ ok: true, system: "bridge", matches: [] }), live = true, extra = {} } = {}) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES ('kryvyi-rih-strike', 1, 1, ?)")
    .run(JSON.stringify({ slug: "kryvyi-rih-strike", xCopy: copy }));
  const env = {
    ...bridgeEnv, EDITOR_TOKENS: JSON.stringify({ josh: await sha256("josh-key") }), X_APPROVERS: "josh",
    X_CLIENT_ID: "client", X_CLIENT_SECRET: "secret", X_REFRESH_TOKEN: "initial", X_ACCOUNT_ID: "123",
    X_TOKEN_KEY: tokenKey(), DB, CADENCE_JSON: JSON.stringify({ minGapMinutes: 0 }), DEDUPE_PEER_KEY: "peer-key", ...extra,
  };
  const state = { live, sends: 0, xCalls: 0, asked: [] };
  strictFetch(t, async (url, init) => {
    if (url === bridgeEnv.BRIDGE_DEDUPE_URL) { state.asked.push({ headers: init.headers, body: init.body }); return bridge(JSON.parse(init.body)); }
    if (url.startsWith("https://deepclearance.com/")) return new Response(state.live ? '<meta name="dispatch-revision" content="1">' : "", { status: state.live ? 200 : 404 });
    state.xCalls++;
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "user-token", refresh_token: "rotated" });
    if (url.endsWith("/users/me")) return Response.json({ data: { id: "123" } });
    if (url === "https://api.x.com/2/tweets") { state.sends++; return Response.json({ data: { id: "900" } }, { status: 201 }); }
  });
  const call = async (body) => worker.fetch(new Request("https://newsroom.example/api/editor/x/kryvyi-rih-strike", {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer josh-key" }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const approve = async () => call({ revision: 1, text: (await (await call()).json()).text, decision: "approve" });
  const peer = (query, key = "peer-key") => worker.fetch(new Request("https://newsroom.example/api/peer/x-dedupe?" + new URLSearchParams(query),
    { headers: key ? { "x-dedupe-key": key } : {} }), env);
  return { env, DB, state, approve, peer };
}

function assertHeld(state, DB, body, reason) {
  assert.equal(body.status, "held");
  assert.match(body.error, reason);
  assert.match(body.error, /Check @deepclearance on X/);
  assert.equal(state.sends, 0, "nothing posted");
  assert.equal(state.xCalls, 0, "X never contacted, not even for a token");
  assert.equal(DB.sql.prepare("SELECT status FROM x_distribution").get().status, "failed");
  assert.equal(DB.sql.prepare("SELECT outcome FROM approvals").get().outcome, "held");
}

for (const [label, bridgeState] of [["approved", "approved"], ["sent", "sent"], ["being sent", "sending"]]) {
  test(`blocks the send when The Bridge has the same post ${label}`, async (t) => {
    const { DB, state, approve } = await setup(t, {
      bridge: () => Response.json({ ok: true, system: "bridge", matches: [{ ref: "post-1", state: bridgeState }] }),
    });
    const response = await approve();
    assert.equal(response.status, 409);
    assertHeld(state, DB, await response.json(), new RegExp(`Bridge already has this post \\(${bridgeState}\\)`));
  });
}

const unclear = {
  "The Bridge can't be reached": [() => { throw new TypeError("fetch failed"); }, /could not be reached/],
  "The Bridge answers with an error": [() => new Response("busy", { status: 503 }), /HTTP 503/],
  "The Bridge answers without a match list": [() => Response.json({ ok: true, system: "bridge" }), /can't read/],
  "The Bridge answers as a duplicate delivery": [() => Response.json({ duplicate: true }), /can't read/],
  "another system answers": [() => Response.json({ ok: true, system: "newsroom", matches: [] }), /can't read/],
  "The Bridge reports an unknown state": [() => Response.json({ ok: true, system: "bridge", matches: [{ ref: "p", state: "maybe" }] }), /can't read/],
  "The Bridge answers with text": [() => new Response("<html>"), /can't read|could not be reached/],
};
for (const [label, [bridge, reason]] of Object.entries(unclear)) {
  test(`stops for a person to check X when ${label}`, async (t) => {
    const { DB, state, approve } = await setup(t, { bridge });
    const response = await approve();
    assert.equal(response.status, 409);
    assertHeld(state, DB, await response.json(), reason);
  });
}

test("stops for a person to check X when the Bridge check is not set up", async (t) => {
  const { DB, state, approve } = await setup(t, { extra: { BRIDGE_DEDUPE_URL: undefined } });
  assertHeld(state, DB, await (await approve()).json(), /not set up/);
  assert.equal(state.asked.length, 0);
});

test("a clear answer lets the post go out, and the question to The Bridge is signed", async (t) => {
  const { DB, state, approve } = await setup(t);
  const response = await approve();
  assert.equal(response.status, 200);
  assert.equal(state.sends, 1);
  assert.equal(DB.sql.prepare("SELECT outcome FROM approvals").get().outcome, "posted");
  const [{ headers, body }] = state.asked;
  assert.deepEqual(JSON.parse(body), { text: `${copy}\n\nhttps://deepclearance.com/dispatches/kryvyi-rih-strike/`,
    url: "https://deepclearance.com/dispatches/kryvyi-rih-strike/", from: "newsroom" });
  const key = Buffer.from(bridgeEnv.BRIDGE_DEDUPE_SECRET.slice(6), "base64");
  const expected = createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  assert.equal(headers["webhook-signature"], "v1," + expected);
});

test("a held post can be approved again once The Bridge clears it", async (t) => {
  let bridgeHas = true;
  const { state, approve } = await setup(t, {
    bridge: () => Response.json({ ok: true, system: "bridge", matches: bridgeHas ? [{ ref: "p", state: "approved" }] : [] }),
  });
  assert.equal((await approve()).status, 409);
  bridgeHas = false;
  assert.equal((await approve()).status, 200);
  assert.equal(state.sends, 1);
});

test("a scheduled post is held, not retried, when The Bridge has it", async (t) => {
  const { env, DB, state, approve } = await setup(t, {
    live: false, bridge: () => Response.json({ ok: true, system: "bridge", matches: [{ ref: "p", state: "sent" }] }),
  });
  assert.equal((await (await approve()).json()).status, "scheduled");
  state.live = true;
  assert.deepEqual(await dispatchScheduled(env, async () => null), { slug: "kryvyi-rih-strike", status: "held" });
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM scheduled_posts").get().n, 0);
  assert.equal(state.sends, 0);
});

test("The Bridge's question: key required, read-only, and only live newsroom posts count", async (t) => {
  const { DB, peer, approve } = await setup(t);
  const asked = { text: copy + "\n\nhttps://deepclearance.com/dispatches/kryvyi-rih-strike/" };
  assert.equal((await peer(asked, null)).status, 401);
  assert.equal((await peer(asked, "wrong")).status, 401);
  assert.equal((await peer({})).status, 400);
  assert.deepEqual(await (await peer(asked)).json(), { ok: true, system: "newsroom", matches: [] });

  await approve();
  const sent = await (await peer(asked)).json();
  assert.equal(sent.matches.length, 1);
  assert.deepEqual({ ref: sent.matches[0].ref, state: sent.matches[0].state }, { ref: "kryvyi-rih-strike@1", state: "sent" });
  // Same words, different punctuation and no link: still the same post.
  assert.equal((await (await peer({ text: "a russian strike on central KRYVYI RIH killed two people including a seven year old boy" })).json()).matches.length, 1);
  // The link alone identifies it, whatever the copy says.
  assert.equal((await (await peer({ text: "New copy", url: "https://www.deepclearance.com/dispatches/kryvyi-rih-strike" })).json()).matches.length, 1);
  assert.equal((await (await peer({ text: "A different story about Kharkiv." })).json()).matches.length, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM approvals").get().n, 1, "asking writes nothing");
});

test("held, failed and old text-only records do not count; a dispatch link counts at any age", async (t) => {
  const { DB, peer } = await setup(t);
  const add = DB.sql.prepare("INSERT INTO approvals (ref, kind, slug, revision, text, text_sha256, actor, actor_method, decision, mode, decided_at, outcome) VALUES ('r', 'x_post', ?, 1, ?, 'h', 'josh', 'editor-key', 'approved', 'queue', ?, ?)");
  const old = new Date(Date.now() - 40 * 86400_000).toISOString();
  add.run("held-one", "Held words here", new Date().toISOString(), "held");
  add.run("failed-one", "Failed words here", new Date().toISOString(), "failed");
  add.run("old-one", "Old words here\n\nhttps://deepclearance.com/dispatches/old-one/", old, "posted");
  DB.sql.prepare("INSERT INTO x_distribution (slug, revision, status, post_id) VALUES ('old-one', 1, 'posted', '1')").run();
  const count = async (query) => (await (await peer(query)).json()).matches.length;
  assert.equal(await count({ text: "Held words here" }), 0);
  assert.equal(await count({ text: "Failed words here" }), 0);
  assert.equal(await count({ text: "Old words here" }), 0, "text match is limited to 30 days");
  assert.equal(await count({ text: "x", url: "https://deepclearance.com/dispatches/old-one/" }), 1);
});

test("fingerprint vectors (The Bridge carries the same code)", () => {
  assert.deepEqual(fingerprint("Hello,  World!\n\nhttps://deepclearance.com/dispatches/a-b/", null), { slug: "a-b", words: "hello world" });
  assert.deepEqual(fingerprint("Ünïcode — test", "https://example.com/x"), { slug: null, words: "ünïcode test" });
  assert.deepEqual(fingerprint("https://t.co/abc", ""), { slug: null, words: "" });
  assert.equal(sameRecord({ slug: null, words: "" }, { slug: null, words: "", at: new Date().toISOString() }), false, "empty text never matches");
});

// Switch: DEDUPE_ENABLED. Off (default) = the peer check is skipped and the send behaves as on main.
const hasIt = () => Response.json({ ok: true, system: "bridge", matches: [{ ref: "p", state: "sent" }] });
const unreachable = () => { throw new TypeError("fetch failed"); };

for (const [label, extra, bridge] of [
  ["the switch is unset", { DEDUPE_ENABLED: undefined }, hasIt],
  ["the switch is \"false\"", { DEDUPE_ENABLED: "false" }, hasIt],
  ["the switch is unset and The Bridge can't be reached", { DEDUPE_ENABLED: undefined }, unreachable],
  ["the switch is off and the Bridge check is not set up", { DEDUPE_ENABLED: undefined, BRIDGE_DEDUPE_URL: undefined }, hasIt],
]) {
  test(`switch off: sends as main and never asks The Bridge when ${label}`, async (t) => {
    const { DB, state, approve } = await setup(t, { bridge, extra });
    const response = await approve();
    assert.equal(response.status, 200);
    assert.equal(state.sends, 1);
    assert.equal(state.asked.length, 0, "The Bridge was not asked");
    assert.equal(DB.sql.prepare("SELECT outcome FROM approvals").get().outcome, "posted");
    assert.equal(DB.sql.prepare("SELECT status FROM x_distribution").get().status, "posted");
  });
}

for (const [label, bridge, reason] of [
  ["The Bridge has it", hasIt, /Bridge already has this post \(sent\)/],
  ["The Bridge can't be reached", unreachable, /could not be reached/],
]) {
  test(`switch on: ${label} still holds the send`, async (t) => {
    const { DB, state, approve } = await setup(t, { bridge, extra: { DEDUPE_ENABLED: "true" } });
    const response = await approve();
    assert.equal(response.status, 409);
    assertHeld(state, DB, await response.json(), reason);
    assert.equal(state.asked.length, 1);
  });
}

test("switch on: a clear answer still sends", async (t) => {
  const { state, approve } = await setup(t, { extra: { DEDUPE_ENABLED: "true" } });
  assert.equal((await approve()).status, 200);
  assert.equal(state.sends, 1);
  assert.equal(state.asked.length, 1);
});

test("the peer endpoint still needs its key with the switch off", async (t) => {
  const { peer } = await setup(t, { extra: { DEDUPE_ENABLED: undefined } });
  assert.equal((await peer({ text: copy }, null)).status, 401);
  assert.equal((await peer({ text: copy })).status, 200);
});
