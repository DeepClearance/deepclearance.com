import assert from "node:assert/strict";
import test from "node:test";
import { autoAdvance, draftLeads } from "../pipeline/run.mjs";
import { scoreStakes } from "../pipeline/editorial.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const NOW = Date.parse("2026-12-20T19:30:00Z");
const URL_N12 = "https://www.mako.co.il/news-politics/2026_q4/Article-652111d2f0392a1033.htm";
const TITLE = "Israeli PM Gadi Eisenkot's team found wiped computers and no records when they took over Netanyahu's office, per Channel 12.";
const TEXT = "Channel 12 reported that Gadi Eisenkot's team found wiped computers and no records, binders or security briefings when they took over Benjamin Netanyahu's office. Eisenkot's team said the staff arriving with him had no handover materials from the outgoing government.";

function setup(t, kind, reply) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const stamp = new Date(NOW - 60_000).toISOString();
  const url = kind === "x" ? URL_N12 : "https://www.justice.gov/opa/pr/eisenkot-office-transition";
  const summary = kind === "x" ? `[original_report:Channel 12][rss_evidence]${TEXT}` : "";
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, summary, published_at, seen_at) VALUES (?, ?, ?, 'h', ?, ?, ?, ?)")
    .run(kind === "x" ? "x:unusual_whales" : "doj-press", kind, url, TITLE, summary, stamp, stamp);
  const calls = { llm: 0 };
  strictFetch(t, async (target) => {
    if (target === url && kind === "x") return new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });
    if (target === url) return new Response(`<html><body><p>${TEXT}</p></body></html>`, { headers: { "content-type": "text/html" } });
    if (target === "https://api.openai.com/v1/chat/completions") {
      calls.llm++;
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply(url)) } }] });
    }
    if (target.startsWith("https://deepclearance.com/dispatches/")) return new Response("", { status: 404 });
    return null;
  });
  const env = { DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k", POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true" };
  return { DB, env, calls };
}

const goodDraft = (url) => ({
  title: "Eisenkot's team found wiped computers in Netanyahu's office",
  slug: "eisenkots-team-found-wiped-computers-in-netanyahus-office",
  summary: "Channel 12 reported that Gadi Eisenkot's team found wiped computers in Benjamin Netanyahu's office.",
  paragraphs: [TEXT],
  xCopy: "Gadi Eisenkot's team found wiped computers and no binders or security briefings after taking over Benjamin Netanyahu's office, Channel 12 reported. The incoming staff received no handover materials from the outgoing government.",
  claims: [{ claim: "Eisenkot's team found wiped computers.", quote: "Gadi Eisenkot's team found wiped computers and no records", sourceUrl: url }],
  limits: "The report does not say who wiped the computers.",
});

test("X leads bypass the stakes gate from sourcing through automatic website publication", async (t) => {
  assert.equal(scoreStakes({ title: TITLE, text: TEXT }).pass, false);
  const { DB, env, calls } = setup(t, "x", goodDraft);
  const report = await draftLeads(env, NOW);
  assert.equal(calls.llm, 1, JSON.stringify(DB.sql.prepare("SELECT status, reason FROM leads").all()));
  assert.equal(report.drafted, 1, JSON.stringify(DB.sql.prepare("SELECT status, reason FROM leads").all()));
  // Older X drafts may have no recorded stakes; auto-publication must not reapply the gate.
  const row = DB.sql.prepare("SELECT slug, payload FROM pipeline_items").get();
  const article = JSON.parse(row.payload);
  delete article.pipeline.stakes;
  DB.sql.prepare("UPDATE pipeline_items SET payload = ? WHERE slug = ?").run(JSON.stringify(article), row.slug);
  const auto = await autoAdvance(env, NOW);
  assert.ok(auto.published, JSON.stringify(DB.sql.prepare("SELECT status, reasons FROM pipeline_items").all()));
});

test("non-X leads still need the minimum stakes score", async (t) => {
  const { DB, env, calls } = setup(t, "feed", goodDraft);
  const report = await draftLeads(env, NOW);
  assert.equal(calls.llm, 0);
  assert.equal(report.lowStakes, 1);
  assert.match(DB.sql.prepare("SELECT reason FROM leads").get().reason, /low_stakes/);
});

test("X leads with unsupported quotes remain blocked", async (t) => {
  const { DB, env, calls } = setup(t, "x", (url) => ({
    ...goodDraft(url),
    claims: [{ claim: "The computers were destroyed.", quote: "Every computer was destroyed in the courtyard", sourceUrl: url }],
  }));
  const report = await draftLeads(env, NOW);
  assert.equal(calls.llm, 1);
  assert.equal(report.drafted, 0);
  assert.equal(report.blocked, 1);
  assert.match(DB.sql.prepare("SELECT reason FROM leads").get().reason, /quote is not in the fetched source/);
});
