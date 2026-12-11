import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const keys = ["id", "status", "posted_at", "text", "url", "x_post_id", "image_url"];

function setup(t, extra = {}) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = { DB, DEDUPE_PEER_KEY: "peer-key", ...extra };
  strictFetch(t, async () => undefined); // any outbound call fails the test: the feed is read-only
  const approve = (slug, { at, outcome = "posted", postId = null, decision = "approved", note = null } = {}) => DB.sql.prepare(
    "INSERT INTO approvals (ref, kind, slug, revision, text, text_sha256, actor, actor_method, decision, mode, decided_at, note, outcome, post_id) VALUES (?, 'x_post', ?, 1, ?, 'h', 'secret-approver', 'bearer', ?, 'queue', ?, ?, ?, ?)",
  ).run(`REF-${slug}`, slug, `copy for ${slug}`, decision, at, note, outcome, postId).lastInsertRowid;
  const sent = (slug, postId, at, updated) => {
    const id = approve(slug, { at, postId });
    DB.sql.prepare("INSERT INTO x_distribution (slug, revision, status, post_id, updated_at) VALUES (?, 1, 'posted', ?, ?)").run(slug, postId, updated);
    return id;
  };
  const queue = (slug, at) => {
    const id = approve(slug, { at: "2026-12-01T00:00:00.000Z", outcome: "scheduled" });
    DB.sql.prepare("INSERT INTO scheduled_posts (slug, revision, text, approval_id, approved_at) VALUES (?, 1, ?, ?, ?)").run(slug, `copy for ${slug}`, id, at);
  };
  const feed = (key = "peer-key", init = {}) => worker.fetch(new Request("https://newsroom.example/api/peer/x-feed",
    { ...init, headers: key === null ? {} : { "x-dedupe-key": key } }), env);
  return { DB, env, approve, sent, queue, feed };
}

test("the feed refuses a missing or wrong key", async (t) => {
  const { feed } = setup(t);
  assert.equal((await feed(null)).status, 401);
  assert.equal((await feed("wrong")).status, 401);
  assert.equal((await feed("")).status, 401);
});

test("the feed fails closed when DEDUPE_PEER_KEY is not configured", async (t) => {
  for (const unset of [undefined, ""]) {
    const { feed } = setup(t, { DEDUPE_PEER_KEY: unset });
    assert.equal((await feed("anything")).status, 401);
    assert.equal((await feed("")).status, 401);
    assert.equal((await feed(null)).status, 401);
  }
});

test("the feed is GET only and does not answer other methods", async (t) => {
  const { feed } = setup(t);
  const response = await feed("peer-key", { method: "POST", body: "{}" });
  assert.notEqual(response.status, 200);
});

test("an empty newsroom returns an empty feed with a timestamp", async (t) => {
  const { feed } = setup(t);
  const response = await feed();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.deepEqual(body.posts, []);
  assert.equal(new Date(body.generated_at).toISOString(), body.generated_at);
});

test("posted and queued posts come back in the agreed shape, newest first", async (t) => {
  const { feed, sent, queue } = setup(t);
  sent("older", "111", "2026-12-10T10:00:00.000Z", "2026-12-10 10:00:05");
  sent("newer", "222", "2026-12-11T09:00:00.000Z", "2026-12-11 09:00:07");
  queue("waiting", "2026-12-11T09:30:00.000Z");
  const { posts } = await (await feed()).json();
  assert.deepEqual(posts.map((p) => p.id), ["REF-waiting", "REF-newer", "REF-older"]);
  for (const post of posts) assert.deepEqual(Object.keys(post), keys);
  assert.deepEqual(posts[1], {
    id: "REF-newer", status: "posted", posted_at: "2026-12-11T09:00:07Z", text: "copy for newer",
    url: "https://x.com/i/web/status/222", x_post_id: "222", image_url: null,
  });
  assert.deepEqual(posts[0], {
    id: "REF-waiting", status: "queued", posted_at: null, text: "copy for waiting",
    url: null, x_post_id: null, image_url: null,
  });
});

test("a queued post sorts by when it was queued, among posted ones", async (t) => {
  const { feed, sent, queue } = setup(t);
  sent("a", "1", "2026-12-11T08:00:00.000Z", "2026-12-11 08:00:00");
  queue("b", "2026-12-11T09:00:00.000Z");
  sent("c", "3", "2026-12-11T10:00:00.000Z", "2026-12-11 10:00:00");
  assert.deepEqual((await (await feed()).json()).posts.map((p) => p.id), ["REF-c", "REF-b", "REF-a"]);
});

test("the feed holds the 50 newest posts, counting posted and queued together", async (t) => {
  const { feed, sent, queue } = setup(t);
  for (let i = 0; i < 60; i++) {
    const minute = String(i).padStart(2, "0");
    sent(`p${i}`, String(1000 + i), `2026-12-11T10:${minute}:00.000Z`, `2026-12-11 10:${minute}:00`);
  }
  for (let i = 0; i < 5; i++) queue(`q${i}`, `2026-12-11T11:0${i}:00.000Z`);
  const { posts } = await (await feed()).json();
  assert.equal(posts.length, 50);
  assert.equal(posts[0].id, "REF-q4");
  assert.equal(posts.filter((p) => p.status === "queued").length, 5);
  assert.equal(posts.at(-1).id, "REF-p15", "5 queued + the newest 45 posted: p59 down to p15");
});

test("rejected, held, lapsed and unsent approvals never appear", async (t) => {
  const { feed, approve, sent } = setup(t);
  sent("good", "1", "2026-12-11T08:00:00.000Z", "2026-12-11 08:00:00");
  approve("rejected", { at: "2026-12-11T08:01:00.000Z", decision: "rejected", outcome: null });
  approve("held", { at: "2026-12-11T08:02:00.000Z", outcome: "held" });
  approve("lapsed", { at: "2026-12-11T08:03:00.000Z", outcome: "lapsed: a newer edition replaced it" });
  approve("nopostid", { at: "2026-12-11T08:04:00.000Z", outcome: "posted", postId: null });
  assert.deepEqual((await (await feed()).json()).posts.map((p) => p.id), ["REF-good"]);
});

test("automatic posts count as posted", async (t) => {
  const { feed, approve } = setup(t);
  approve("auto-one", { at: "2026-12-11T08:00:00.000Z", decision: "auto", postId: "77" });
  const { posts } = await (await feed()).json();
  assert.deepEqual(posts.map((p) => [p.status, p.x_post_id, p.posted_at]), [["posted", "77", "2026-12-11T08:00:00.000Z"]]);
});

test("the feed leaks no approver, note or hash", async (t) => {
  const { feed, approve } = setup(t);
  approve("x", { at: "2026-12-11T08:00:00.000Z", postId: "5", note: "internal-note" });
  const raw = await (await feed()).text();
  for (const secret of ["secret-approver", "internal-note", "peer-key", "bearer"]) assert.equal(raw.includes(secret), false, secret);
});

test("reading the feed writes nothing and a wrong key counts as a failed sign-in", async (t) => {
  const { feed, DB, sent } = setup(t);
  sent("a", "1", "2026-12-11T08:00:00.000Z", "2026-12-11 08:00:00");
  const count = () => ["approvals", "x_distribution", "scheduled_posts"].map((table) => DB.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const before = count();
  await feed();
  assert.deepEqual(count(), before);
  await feed("wrong");
  assert.equal(DB.sql.prepare("SELECT SUM(failures) AS n FROM auth_failures").get().n, 1);
});
