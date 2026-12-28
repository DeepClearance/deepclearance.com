import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { d1, strictFetch } from "./helpers.mjs";
import worker from "../worker.mjs";
import { layoutHeadline, dispatchCardSvg } from "../pipeline/card-template.mjs";

// Mirror Wrangler's Data and CompiledWasm module imports in Node tests.
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && /\.(?:bin|wasm)$/.test(url)) {
      const bytes = readFileSync(new URL(url));
      const load = `Uint8Array.from(atob("${bytes.toString("base64")}"), c => c.charCodeAt(0))`;
      const value = url.endsWith(".wasm") ? `new WebAssembly.Module(${load})` : `${load}.buffer`;
      return { format: "module", source: `export default ${value};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const title = "Federal Reserve opens feedback on bank reporting rules";
const date = "2026-12-06";
async function setup(t) {
  const DB = d1("schema.sql", "pipeline-schema.sql", "x-schema.sql");
  const objects = new Map();
  const env = { CARD_RENDERER: "dispatch", EDITOR_TOKEN: "editor-unit", DB,
    MEDIA: {
      put: async (key, body, opts) => objects.set(key, { body, ...opts }),
      get: async (key) => objects.get(key),
    },
  };
  strictFetch(t, () => null);
  const request = (path, payload, auth = true) => worker.fetch(new Request("https://newsroom.example/api/" + path, {
    method: payload ? "PUT" : "GET", body: payload && JSON.stringify(payload),
    headers: auth ? { authorization: "Bearer editor-unit" } : {},
  }), env);
  return { DB, env, request, objects };
}

test("saving an unpublished Dispatch renders a PNG that private X preview can retrieve", async (t) => {
  const { DB, objects, request } = await setup(t);
  const body = { title, date, revision: 0, publish: false, xCopy: "Read the Dispatch." };
  const response = await request("editor/dispatches/bank-reporting", body);
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(saved.cardWarning, null);
  assert.equal(saved.published, false);
  assert.match(saved.image.key, /^[a-f0-9]{64}\.png$/);
  assert.match(saved.image.alt, /Federal Reserve/);
  const png = objects.get(saved.image.key);
  assert.deepEqual([...png.body.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.body.buffer, png.body.byteOffset);
  assert.equal(view.getUint32(16), 1200);
  assert.equal(view.getUint32(20), 630);
  const preview = await (await request("editor/x-draft-preview/bank-reporting")).json();
  assert.deepEqual(preview.image, saved.image);
  assert.equal((await request("editor/media/" + saved.image.key)).headers.get("content-type"), "image/png");
  assert.equal((await request("editor/x-draft-preview/bank-reporting", null, false)).status, 401);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM editions WHERE published = 1").get().n, 0);

  const updated = await (await request("editor/dispatches/bank-reporting", { ...body, ...saved, title: "New headline", revision: 1 })).json();
  assert.notEqual(updated.image.key, saved.image.key);
  assert.match(updated.image.alt, /New headline/);
  const manual = { key: "a".repeat(64) + ".png", alt: "Uploaded chart" };
  const manualSave = await (await request("editor/dispatches/bank-reporting", { ...body, image: manual, revision: 2 })).json();
  assert.deepEqual(manualSave.image, manual);
});

test("render errors leave the saved draft intact and visible to the editor", async (t) => {
  const { env, request } = await setup(t);
  env.MEDIA.put = async () => { throw new Error("simulated storage failure"); };
  const saved = await (await request("editor/dispatches/bank-reporting", { title, revision: 0, publish: false })).json();
  assert.equal(saved.published, false);
  assert.equal(saved.image, null);
  assert.match(saved.cardWarning, /generation failed/);
});

test("the layout wraps long headlines and escapes markup", () => {
  const { lines } = layoutHeadline("Record ".repeat(35));
  assert.ok(lines.length <= 4);
  const { svg, alt } = dispatchCardSvg({ title: 'Markets & regulation: <proposal>', date }, "AA==");
  assert.ok(svg.includes("Markets &amp;"));
  assert.ok(svg.includes("&lt;proposal&gt;"));
  assert.match(alt, /Markets & regulation/);
});

test("a passing pipeline draft gets a real card in its unpublished revision", async (t) => {
  const { DB, env, objects, request } = await setup(t);
  const sourceUrl = "https://www.sec.gov/dispatch-card-fixture";
  const excerpt = "The agency opened a 60-day public comment period on its proposed disclosure rule. Comments close on February 15 under the published docket.";
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, seen_at) VALUES (?, 'feed', ?, 'fixture', ?, ?)").run("sec", sourceUrl, title, date);
  env.LLM_PROVIDER = "workers-ai";
  env.CADENCE_JSON = JSON.stringify({ minStakesScore: 0 });
  env.LLM_MODEL = "unit-test";
  env.AI = { run: async () => ({ response: {
    title, slug: "federal-reserve-opens-feedback-on-bank-reporting-rules", summary: excerpt, xCopy: excerpt,
    paragraphs: [excerpt], claims: [{ claim: excerpt, quote: excerpt, sourceUrl }],
  } }) };
  strictFetch(t, (url) => url === sourceUrl ? new Response(excerpt, { headers: { "content-type": "text/plain" } }) : null);
  const { draftLeads } = await import("../pipeline/run.mjs");
  const report = await draftLeads(env, Date.parse(date + "T12:00:00Z"));
  assert.equal(report.drafted, 1);
  const draft = DB.sql.prepare("SELECT published, content FROM editions").get();
  assert.equal(draft.published, 0);
  const { image } = JSON.parse(draft.content);
  assert.ok(objects.has(image.key));
  const preview = await (await request("editor/x-draft-preview/federal-reserve-opens-feedback-on-bank-reporting-rules")).json();
  assert.deepEqual(preview.image, image);
});

test("a saved credit and illustration appear on the card without changing publication state", async (t) => {
  const { request, objects, DB } = await setup(t);
  const key = "b".repeat(64) + ".png";
  const art = readFileSync(new URL("../pipeline/card-assets/lockup-white.bin", import.meta.url));
  objects.set(key, { size: art.byteLength, httpMetadata: { contentType: "image/png" }, arrayBuffer: async () => new Uint8Array(art).buffer });
  const path = "editor/dispatches/credited-art";
  const body = { title, date, publish: false, revision: 0, cardArtwork: { key, kind: "illustration", credit: "Editorial team", description: "A sample illustration" } };
  const missingCredit = await request(path, { ...body, cardArtwork: { ...body.cardArtwork, credit: "" } });
  assert.equal(missingCredit.status, 400);
  const savedResponse = await request(path, body);
  const saved = await savedResponse.json();
  assert.equal(savedResponse.status, 200);
  assert.match(saved.image.alt, /Illustration: A sample illustration. Credit: Editorial team/);
  const preview = await (await request("editor/x-draft-preview/credited-art")).json();
  assert.deepEqual(preview.image, saved.image);
  const source = { title: "Sample registry", url: "https://example.org/registry" };
  const revision = await (await request(path, { ...body, image: saved.image, sources: [source], revision: 1 })).json();
  assert.notEqual(revision.image.key, saved.image.key);
  assert.match(revision.image.alt, /Source: Sample registry/);
  assert.equal(DB.sql.prepare("SELECT count(*) AS n FROM editions WHERE published = 1").get().n, 0);
});
