import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

const script = readFileSync(new URL("../ui/editor.js", import.meta.url), "utf8");

function editor(fetch) {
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
  return { get, select: () => vm.runInContext('lockedSlug = "saved-draft"', ctx) };
}

test("an unsaved draft explains why X preview cannot open next to the controls", async () => {
  const { get } = editor(() => assert.fail("must not fetch an unsaved draft"));
  await get("preview-x-draft").onclick();
  assert.match(get("x-preview-feedback").textContent, /Save the Dispatch/);
  assert.equal(get("x-draft-dialog").opened, false);
});

test("a saved draft shows loading, then opens the private preview without a write", async () => {
  let finish;
  const { get, select } = editor((url, options) => {
    assert.equal(url, "/api/editor/x-draft-preview/saved-draft");
    assert.equal(options.method, undefined);
    return new Promise(resolve => { finish = resolve; });
  });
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
  const { get, select } = editor(async () => ({
    ok: false, json: async () => ({ error: "Publish this Dispatch to the website first." }),
  }));
  select();
  await get("review-x").onclick();
  assert.match(get("x-preview-feedback").textContent, /Publish this Dispatch/);
  assert.equal(get("x-dialog").opened, false);
});
