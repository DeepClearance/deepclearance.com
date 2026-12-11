import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../worker.mjs";
import { d1, sha256, strictFetch, tokenKey } from "./helpers.mjs";

const copy = "A Russian strike on central Kryvyi Rih killed two people, including a seven-year-old boy.";
const other = "The central bank held rates at 4.5 percent and signalled no cuts before spring.";

// Two live Dispatches. DEDUPE_ENABLED is on and The Bridge is NOT configured (no URL, no secret).
// `timeline` is what X says @deepclearance recently posted; it can also fail.
async function setup(t, { env: extra = {}, timeline = () => Response.json({ data: [] }), copies = { "strike-a": copy, "strike-b": copy, "rates": other } } = {}) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  for (const [slug, xCopy] of Object.entries(copies)) {
    DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 1, ?)").run(slug, JSON.stringify({ slug, xCopy }));
  }
  const env = {
    EDITOR_TOKENS: JSON.stringify({ josh: await sha256("josh-key") }), X_APPROVERS: "josh", DEDUPE_ENABLED: "true",
    X_CLIENT_ID: "client", X_CLIENT_SECRET: "secret", X_REFRESH_TOKEN: "initial", X_ACCOUNT_ID: "123",
    X_TOKEN_KEY: tokenKey(), DB, CADENCE_JSON: JSON.stringify({ minGapMinutes: 0 }), ...extra,
  };
  const state = { sends: 0, bridgeCalls: 0, timelineCalls: 0 };
  strictFetch(t, async (url) => {
    if (url.includes("bridge.example")) { state.bridgeCalls++; return new Response("must not be asked", { status: 500 }); }
    if (url.startsWith("https://deepclearance.com/")) return new Response('<meta name="dispatch-revision" content="1">');
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "user-token", refresh_token: "rotated" });
    if (url.endsWith("/users/me")) return Response.json({ data: { id: "123" } });
    if (url.includes("/users/123/tweets")) { state.timelineCalls++; return timeline(url); }
    if (url === "https://api.x.com/2/tweets") { state.sends++; return Response.json({ data: { id: "900" + state.sends } }, { status: 201 }); }
  });
  const approve = async (slug) => {
    const call = (body) => worker.fetch(new Request(`https://newsroom.example/api/editor/x/${slug}`, {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer josh-key" }, body: body ? JSON.stringify(body) : undefined,
    }), env);
    return call({ revision: 1, text: (await (await call()).json()).text, decision: "approve" });
  };
  return { DB, state, approve };
}

const off = { BRIDGE_PEER_DEDUPE: "off" };

test("off + no Bridge config: a fresh post goes out and The Bridge is never asked", async (t) => {
  const { DB, state, approve } = await setup(t, { env: off });
  assert.equal((await approve("strike-a")).status, 200);
  assert.equal(state.sends, 1);
  assert.equal(state.bridgeCalls, 0);
  assert.equal(DB.sql.prepare("SELECT status FROM x_distribution").get().status, "posted");
});

test("off: a post whose words are already in the ledger is held, nothing is sent", async (t) => {
  const { DB, state, approve } = await setup(t, { env: off });
  assert.equal((await approve("strike-a")).status, 200);
  const response = await approve("strike-b");
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.status, "held");
  assert.match(body.error, /newsroom already has this post \(sent\)/);
  assert.equal(state.sends, 1, "only the first went out");
  assert.equal(DB.sql.prepare("SELECT status FROM x_distribution WHERE slug = 'strike-b'").get().status, "failed");
  assert.equal((await approve("rates")).status, 200, "a different story still goes out");
  assert.equal(state.sends, 2);
});

test("off: a post @deepclearance already has on X (made by hand, link expanded) is held", async (t) => {
  const { state, approve } = await setup(t, {
    env: off,
    timeline: () => Response.json({ data: [{ id: "1", created_at: new Date().toISOString(),
      text: "Different words https://t.co/abc", entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://deepclearance.com/dispatches/strike-a/" }] } }] }),
  });
  const body = await (await approve("strike-a")).json();
  assert.equal(body.status, "held");
  assert.match(body.error, /already has this post on X/);
  assert.equal(state.sends, 0);
});

test("off: an X timeline that cannot be read does not stop a fresh post", async (t) => {
  const { state, approve } = await setup(t, { env: off, timeline: () => new Response("nope", { status: 403 }) });
  assert.equal((await approve("strike-a")).status, 200);
  assert.equal(state.timelineCalls, 1);
  assert.equal(state.sends, 1);
});

test("on (switch unset or anything but 'off'): Bridge config missing still holds, as before", async (t) => {
  for (const extra of [{}, { BRIDGE_PEER_DEDUPE: "on" }, { BRIDGE_PEER_DEDUPE: "OFF " }]) {
    const { state, approve } = await setup(t, { env: extra });
    const response = await approve("strike-a");
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /not set up/);
    assert.equal(state.sends, 0);
    assert.equal(state.timelineCalls, 0, "X timeline is only read when the switch is off");
  }
});

test("wrangler.toml ships the switch off", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /^BRIDGE_PEER_DEDUPE = "off"$/m);
});
