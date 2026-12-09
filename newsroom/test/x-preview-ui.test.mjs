import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

const script = readFileSync(new URL("../ui/editor.js", import.meta.url), "utf8");

function editor(userFetch) {
  const fetch = (url, options) => {
    const u = String(url);
    if (u.includes("/api/editor/whoami") || u.includes("/api/editor/session")) {
      return Promise.reject(new Error("signed out"));
    }
    return userFetch(url, options);
  };
  const elements = new Map();
  const element = () => ({
    elements: {}, opened: false, textContent: "",
    removeAttribute() {}, replaceChildren() {},
    showModal() { this.opened = true; },
  });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const ctx = vm.createContext({
    document: { getElementById: get, createElement: element },
    fetch,
  });
  vm.runInContext(script, ctx);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    get,
    select: () => vm.runInContext('lockedSlug = "saved-draft"', ctx),
    settle,
  };
}

test("an unsaved draft explains why X preview cannot open next to the controls", async () => {
  const { get, settle } = editor(() => assert.fail("must not fetch an unsaved draft"));
  await settle();
  await settle();
  await get("preview-x-draft").onclick();
  assert.match(get("x-preview-feedback").textContent, /Save the Dispatch/);
  assert.equal(get("x-draft-dialog").opened, false);
});

test("a saved draft shows loading, then opens the private preview without a write", async () => {
  let finish;
  const { get, select, settle } = editor((url, options) => {
    assert.equal(url, "/api/editor/x-draft-preview/saved-draft");
    assert.equal(options.method, undefined);
    return new Promise(resolve => { finish = resolve; });
  });
  await settle();
  await settle();
  select();
  const result = get("preview-x-draft").onclick();
  assert.match(get("x-preview-feedback").textContent, /Loading/);
  finish({ ok: true, json: async () => ({
    text: "Draft post", url: "https://deepclearance.com/dispatch/saved-draft",
    revision: 1, length: 10, maxLength: 280, sources: [],
  }) });
  await result;
  assert.equal(get("x-draft-dialog").opened, true);
  assert.equal(get("x-draft-copy").textContent, "Draft post");
  assert.equal(get("x-preview-feedback").textContent, "");
});

test("the live-review rejection is visible near the X buttons", async () => {
  const { get, select, settle } = editor(async () => ({
    ok: false, json: async () => ({ error: "Save the Dispatch before reviewing its X post." }),
  }));
  await settle();
  await settle();
  select();
  await get("review-x").onclick();
  assert.match(get("x-preview-feedback").textContent, /Save the Dispatch/);
  assert.equal(get("x-dialog").opened, false);
});

const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");

test("sign-in tells the editor the stored hash is not the key", () => {
  assert.match(html, /leave the key empty/);
  assert.match(html, /A SHA-256 of that key will not sign you in/);
  assert.match(html, /id="login-error"/);
  assert.doesNotMatch(script, /standard editorial artwork/);
  assert.doesNotMatch(script, /website-published editions only/);
  assert.match(script, /used when a card is rendered/);
});

test("the screen markup keeps the existing controls on their own views", () => {
  assert.match(html, /id="view-desk"/);
  assert.match(html, /id="view-dispatch"/);
  assert.match(html, /id="view-approval"/);
  assert.match(html, /id="view-pipeline"/);
  assert.match(html, /id="view-account"/);
  assert.match(html, /id="view-records"/);
  assert.match(html, /id="preview-x-draft"[^>]*>Preview X draft/);
  assert.match(html, /id="review-x"[^>]*>Review approval/);
  assert.match(html, /id="send-x">Approve and publish/);
  assert.match(html, /id="publish">Publish to website/);
  assert.match(html, /id="connect-x"/);
});

const pipelineBody = () => ({
  mode: "queue", autoRequested: false, killSwitch: false,
  cadence: { maxPerHour: 2, postsPerDay: 4, minGapMinutes: 30 },
  gate: null, scheduled: [], items: [],
});

function page({ userFetch, location, sessionStorage, history, addEventListener }) {
  const elements = new Map();
  const element = () => ({
    elements: {}, opened: false, hidden: false, textContent: "", value: "", readOnly: false,
    files: [], children: [], dataset: {},
    removeAttribute() {}, setAttribute() {},
    replaceChildren(...nodes) { this.children = nodes; },
    append(...nodes) { this.children.push(...nodes); },
    showModal() { this.opened = true; },
    addEventListener() {}, remove() {}, click() {},
    querySelectorAll() { return this.children?.filter((node) => node?.dataset?.field) || []; },
    reset() {},
  });
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const names = ["slug", "title", "summary", "date", "article", "xCopy", "alt", "storyArt", "storyArtKind", "storyArtCredit", "storyArtDescription", "card"];
  get("editor").elements = Object.fromEntries(names.map((name) => [name, { value: "", readOnly: false, files: [] }]));
  const ctx = {
    document: { getElementById: get, createElement: () => element() },
    fetch: userFetch,
    URLSearchParams,
  };
  if (addEventListener) ctx.addEventListener = addEventListener;
  if (location) ctx.location = location;
  if (sessionStorage) ctx.sessionStorage = sessionStorage;
  if (history) ctx.history = history;
  vm.runInContext(script, vm.createContext(ctx));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { get, settle };
}

const saved = { slug: "saved-draft", title: "Saved title", revision: 2, published: false };

function sessionFetch(x, extra = {}) {
  return (url) => {
    const path = String(url).replace(/^\/api\/editor\//, "");
    if (path === "whoami") return jsonBody({ user: "josh", method: "editor-key" });
    if (path === "dispatches") return jsonBody([saved]);
    if (path === "pipeline") return jsonBody(pipelineBody());
    if (path === "x-connection") return jsonBody(x);
    if (extra[path]) return extra[path](url);
    return Promise.reject(new Error(path));
  };
}

function jsonBody(body) {
  return Promise.resolve({ ok: true, json: async () => body, blob: async () => new Blob(["{}"]) });
}

test("a hash slug reopens Dispatch after sign-in", async () => {
  const { get, settle } = page({
    location: { hash: "#/dispatch/saved-draft", search: "", pathname: "/" },
    userFetch: sessionFetch({ clientReady: true, connected: false, canConnect: true, callbackUrl: "https://newsroom.example/oauth/x/callback" }),
  });
  await settle();
  await settle();
  assert.equal(get("view-dispatch").hidden, false);
  assert.equal(get("view-desk").hidden, true);
  assert.equal(get("editor").elements.slug.value, "saved-draft");
  assert.equal(get("editor").elements.title.value, "Saved title");
  assert.match(get("x-preview-feedback").textContent, /Preview shows the saved draft/);
  assert.doesNotMatch(get("x-preview-feedback").textContent, /website-published/);
});

test("a legacy X secret is not labeled Connected", async () => {
  const { get, settle } = page({
    userFetch: sessionFetch({
      clientReady: true, connected: true, source: "legacy-seed", accountId: "99",
      username: null, canConnect: true, callbackUrl: "https://newsroom.example/oauth/x/callback",
    }),
  });
  await settle();
  await settle();
  for (const id of ["shell-x", "x-connection", "desk-connection"]) {
    assert.match(get(id).textContent, /Old X token on the Worker/);
    assert.doesNotMatch(get(id).textContent, /Connected/);
  }
  assert.equal(get("connect-x").hidden, false);
  assert.equal(get("connect-x").textContent, "Reconnect X");
  assert.match(get("x-callback").textContent, /oauth\/x\/callback/);
});

test("a newsroom connection names the X account", async () => {
  const { get, settle } = page({
    userFetch: sessionFetch({
      clientReady: true, connected: true, source: "newsroom", accountId: "123",
      username: "deepclearance", canConnect: true, connectedBy: "josh",
      connectedAt: "2026-12-09T17:00:00.000Z",
      callbackUrl: "https://newsroom.example/oauth/x/callback",
    }),
  });
  await settle();
  await settle();
  assert.match(get("shell-x").textContent, /Connected as @deepclearance/);
  assert.match(get("x-connection").textContent, /Connected as @deepclearance/);
  assert.match(get("x-connection").textContent, /josh/);
  assert.equal(get("desk-connection").hidden, true);
  assert.equal(get("connect-x").textContent, "Reconnect X");
});

test("an X callback opens Account and keeps the dispatch slug", async () => {
  const bag = new Map([["newsroom-open-slug", "saved-draft"]]);
  const location = { search: "?x=connected", pathname: "/", hash: "" };
  const { get, settle } = page({
    location,
    sessionStorage: {
      getItem: (key) => bag.get(key) ?? null,
      setItem: (key, value) => bag.set(key, String(value)),
      removeItem: (key) => bag.delete(key),
    },
    history: {
      replaceState(_state, _title, url) {
        const hashAt = String(url).indexOf("#");
        location.hash = hashAt >= 0 ? String(url).slice(hashAt) : "";
        location.search = "";
      },
    },
    userFetch: sessionFetch({
      clientReady: true, connected: true, source: "newsroom", accountId: "123",
      username: "deepclearance", canConnect: true,
      callbackUrl: "https://newsroom.example/oauth/x/callback",
    }),
  });
  await settle();
  await settle();
  assert.equal(location.hash, "#/account");
  assert.equal(get("view-account").hidden, false);
  assert.match(get("x-oauth").textContent, /Nothing was posted/);
  assert.equal(get("editor").elements.slug.value, "saved-draft");
  assert.equal(get("status").textContent, "");
});

test("Connect X remembers the slug and nothing else", async () => {
  const bag = new Map();
  const location = { hash: "#/dispatch/saved-draft", search: "", pathname: "/", assigned: "" };
  location.assign = (url) => { location.assigned = url; };
  const { get, settle } = page({
    location,
    sessionStorage: {
      getItem: (key) => bag.get(key) ?? null,
      setItem: (key, value) => bag.set(key, String(value)),
      removeItem: (key) => bag.delete(key),
    },
    userFetch: sessionFetch(
      { clientReady: true, connected: false, canConnect: true, callbackUrl: "https://newsroom.example/oauth/x/callback" },
      { "x-connect": () => jsonBody({ authorizeUrl: "https://x.com/i/oauth2/authorize" }) },
    ),
  });
  await settle();
  await settle();
  await get("connect-x").onclick();
  assert.equal(bag.get("newsroom-open-slug"), "saved-draft");
  assert.equal([...bag.keys()].join(","), "newsroom-open-slug");
  assert.equal(location.assigned, "https://x.com/i/oauth2/authorize");
});

test("a new dispatch stays on Dispatch when the hash has no slug", async () => {
  const listeners = [];
  const location = {
    search: "", pathname: "/", _hash: "",
    get hash() { return this._hash; },
    set hash(value) {
      this._hash = value;
      for (const fn of listeners) fn();
    },
  };
  const { get, settle } = page({
    location,
    addEventListener(type, fn) { if (type === "hashchange") listeners.push(fn); },
    userFetch: sessionFetch({ clientReady: true, connected: false, canConnect: false, callbackUrl: "" }),
  });
  await settle();
  await settle();
  get("new").onclick();
  assert.equal(location.hash, "#/dispatch");
  assert.equal(get("view-dispatch").hidden, false);
  assert.equal(get("view-desk").hidden, true);
  assert.equal(get("editor").elements.slug.value, "");
});

test("a failed sign-in stays beside the form", async () => {
  const { get, settle } = page({
    userFetch: (url) => {
      const path = String(url).replace(/^\/api\/editor\//, "");
      if (path === "whoami") return Promise.reject(new Error("signed out"));
      if (path === "session") return Promise.resolve({ ok: false, json: async () => ({ error: "Too many failed sign-ins. Try again later." }) });
      return Promise.reject(new Error(path));
    },
  });
  await settle();
  await settle();
  get("key").value = "not-the-key";
  get("login").onsubmit({ preventDefault() {} });
  await settle();
  await settle();
  assert.equal(get("login-error").textContent, "Too many failed sign-ins. Try again later.");
});

test("the sign-in check does not take the save lock", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const { get, settle } = page({
    userFetch: (url) => String(url).includes("whoami")
      ? pending.then(() => ({ ok: true, json: async () => ({ user: "josh", method: "editor-key" }) }))
      : Promise.reject(new Error("later")),
  });
  await settle();
  await get("preview-x-draft").onclick();
  assert.match(get("x-preview-feedback").textContent, /Save the Dispatch/);
  assert.doesNotMatch(get("x-preview-feedback").textContent, /still working/);
  release({ ok: false, json: async () => ({ error: "signed out" }) });
  await settle();
});
