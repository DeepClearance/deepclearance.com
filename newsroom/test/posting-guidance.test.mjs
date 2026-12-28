import assert from "node:assert/strict";
import test from "node:test";
import { SYSTEM_PROMPT, draftFromEvidence } from "../pipeline/draft.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { loadConfig } from "../pipeline/config.mjs";
import { byPriority, draftPriority, leadPriority, rankLeads, scaleFigure } from "../pipeline/priority.mjs";
import { sentenceCount, unexplainedAcronyms } from "../pipeline/quality.mjs";
import { autoAdvance, draftLeads } from "../pipeline/run.mjs";
import { d1, strictFetch } from "./helpers.mjs";

// Deep Clearance Posting Guidance (Josh, 2026-12-17): reach-order ranking, three-sentence X copy,
// ordinary language, link at the end, evidence boundary.

test("scale: a stated number of people or sum of money, not percentages, dates or sentences", () => {
  const cases = [
    ["One million people are trapped in Taiz", "One million people"],
    ["More than 30,000 people have fled violence", "30,000 people"],
    ["ordered to pay disgorgement of $1,313,573", "$1,313,573"],
    ["raised more than $12 million from approximately 48 investors", "$12 million"],
    ["fines Google $1B", "$1B"],
    ["a £4.5bn contract", "£4.5bn"],
    ["297 people dead and 150 injured", "297 people dead"],
  ];
  for (const [text, want] of cases) assert.equal(scaleFigure(text), want, text);
  for (const text of ["97.7% of mortgages were current", "sentenced to 24 months in prison", "H.R. 185 vetoed", "Step 1 by the end of 2027", "", null]) {
    assert.equal(scaleFigure(text), null, String(text));
  }
});

test("three-sentence limit: URLs, decimals, initials and abbreviations do not end a sentence", () => {
  assert.equal(sentenceCount("The U.S. fined Example Inc. $1.5M on Jan. 5. No. 2 was cleared. H.R. 185 was vetoed."), 3);
  assert.equal(sentenceCount("A court ordered Hans K. Hernandez to pay $500,000. The complaint alleged losses of $1.7 million"), 2);
  assert.equal(sentenceCount("See https://www.sec.gov/litigation/lr-26722.htm now. Done."), 2);
  assert.equal(sentenceCount("Is it? Yes! No."), 3);
  assert.equal(sentenceCount("One. Two. Three. Four."), 4);
  assert.equal(sentenceCount("97.7% of loans current in the U.K. and the E.U."), 1);
  assert.equal(sentenceCount(""), 0);
});

test("ordinary language: institutional acronyms need a plain description first; everyday ones pass", () => {
  for (const [text, want] of [
    ["SEC obtains final judgment against a former adviser", ["SEC"]],
    ["OCC: 97.7% of mortgages current and performing in Q3 2026", ["OCC"]],
    ["UK industry invited to explore D4NA technologies", ["D4NA"]],
    ["MOD investigates heli emissions", ["MOD"]],
    ["FAA has yet to address safety concerns related to severe weather", ["FAA"]],
  ]) assert.deepEqual(unexplainedAcronyms(text), want, text);
  for (const text of [
    "The Securities and Exchange Commission (SEC) said. The SEC agreed.",
    "the Office of the Comptroller of the Currency (OCC) reported",
    "Government Accountability Office, or GAO, found",
    "GAO, the Government Accountability Office, found",
    "US, UK, EU and UN officials met as GDP fell; the CEO and AI rules",
    "H.R. 185 vetoed by the U.S. President",
    "COVID-19 rules; Charles III; 30,000 displaced in Q3",
    "Haiti: Over 30,000 displaced in two weeks",
  ]) assert.deepEqual(unexplainedAcronyms(text), [], text);
});

const SRC = "https://www.sec.gov/newsroom/press-releases/2026-1";
const config = loadConfig({});
const evidence = [{ ok: true, status: 200, url: SRC, finalUrl: SRC, fetchedAt: "2026-12-17T12:00:00Z", sha256: "a",
  text: "The Securities and Exchange Commission today charged Example Corp. with misleading investors." }];
const good = { slug: "regulator-charges-example-corp", title: "Regulator charges Example Corp. over reserve disclosures", summary: "Charges filed today.",
  paragraphs: ["Body."], xCopy: "The US securities regulator charged Example Corp. with misleading investors about its reserves. The complaint alleges the misstatements ran across two annual filings.",
  claims: [{ claim: "Charged.", quote: "today charged Example Corp. with misleading investors", sourceUrl: SRC }] };

test("guardrails: over three sentences, unexplained acronyms and links inside the copy are blocked", () => {
  assert.deepEqual(checkDraft(good, evidence, config).reasons, []);
  const four = checkDraft({ ...good, xCopy: "One fact. Two facts. Three facts. Four facts." }, evidence, config).reasons;
  assert.ok(four.includes("X copy is over 3 sentences."), four.join());
  const acronym = checkDraft({ ...good, xCopy: "The SEC charged Example Corp. with misleading investors." }, evidence, config).reasons;
  assert.ok(acronym.includes("X copy uses an acronym without a plain description: SEC."), acronym.join());
  const defined = checkDraft({ ...good, xCopy: "The Securities and Exchange Commission (SEC) charged Example Corp. over reserve disclosures. The complaint alleges investors were misled." }, evidence, config).reasons;
  assert.deepEqual(defined, []);
  const linked = checkDraft({ ...good, xCopy: "Charged. " + SRC }, evidence, config).reasons;
  assert.ok(linked.includes("X copy contains a link; the dispatch link is added at the end."), linked.join());
});

test("lead ranking: circulating claim, then scale, then multi-document pattern, then the rest; newest first within a tier", () => {
  const at = (h) => new Date(Date.parse("2026-12-17T12:00:00Z") - h * 3600_000).toISOString();
  const leads = [
    { id: 1, source_id: "sec", kind: "feed", title: "Agency updates guidance page", seen_at: at(0) },
    { id: 2, source_id: "un", kind: "feed", title: "Over 30,000 people displaced in two weeks", seen_at: at(5) },
    { id: 3, source_id: "x:reuters", kind: "x", title: "Officials say the strike hit a depot", seen_at: at(6) },
    { id: 4, source_id: "gao", kind: "feed", title: "Air traffic control staffing shortfalls persist", seen_at: at(3) },
    { id: 5, source_id: "gao", kind: "feed", title: "Air traffic control staffing review", seen_at: at(4) },
    { id: 6, source_id: "un", kind: "feed", title: "Appeal seeks $1.9 billion for South Sudan", seen_at: at(1) },
  ];
  assert.deepEqual(rankLeads(leads).map((lead) => lead.id), [3, 6, 2, 4, 5, 1]);
  assert.equal(leadPriority(leads[0], leads).tier, 4);
  assert.equal(leadPriority(leads[3], leads).tier, 3);
});

test("draft priority: a correction counts only for a circulating claim; scale only when the copy states it", () => {
  const primary = (url) => ({ primary: true, sourceUrl: url });
  assert.deepEqual(draftPriority({ xCopy: "Officials said 2 died; the report records 14 people killed.", move: "correction", correctsCirculatingClaim: true }, { kind: "x" }, [primary(SRC)]),
    { tier: 1, move: "correction", scale: "14 people killed", correction: true, documents: 1 });
  assert.equal(draftPriority({ xCopy: "No figure here.", correctsCirculatingClaim: true }, { kind: "feed" }, [primary(SRC)]).tier, 4, "no circulating claim, no correction");
  assert.equal(draftPriority({ xCopy: "A court ordered $500,000 in penalties.", move: "bogus" }, { kind: "feed" }, []).move, "scale", "unknown moves fall back");
  assert.equal(draftPriority({ xCopy: "Two reports, same omission.", move: "pattern" }, { kind: "feed" }, [primary(SRC), primary(SRC + "b")]).tier, 3);
  assert.equal(draftPriority({ xCopy: "The plan gives no cost estimate.", move: "missing_calculation" }, {}, [primary(SRC)]).tier, 4);
  const a = { priority: { tier: 2, scale: "x" }, at: 1 }, b = { priority: { tier: 2, scale: null }, at: 9 }, c = { priority: { tier: 1, scale: null }, at: 0 };
  assert.deepEqual([b, a, c].sort(byPriority), [c, a, b]);
});

test("acronyms explained in parentheses pass in either order; bare acronyms are blocked (Josh, 20:26)", () => {
  for (const text of [
    "SEC (US securities regulator) obtains final judgment against a former adviser",
    "US securities regulator (SEC) obtains final judgment against a former adviser",
    "OCC (federal bank regulator): 97.7% of mortgages current and performing",
    "The federal bank regulator (OCC) reported 97.7% of mortgages current",
    "SECs (US securities regulators) do not apply here",
  ]) assert.deepEqual(unexplainedAcronyms(text), [], text);
  for (const text of ["SEC obtains final judgment", "SEC (2026) report", "SEC () said", "SEC (SEC) said"]) {
    assert.deepEqual(unexplainedAcronyms(text), ["SEC"], text);
  }
  assert.deepEqual(checkDraft({ ...good, xCopy: "SEC (US securities regulator) charged Example Corp. with misleading investors. The complaint covers reserve disclosures in annual filings." }, evidence, config).reasons, []);
  assert.deepEqual(checkDraft({ ...good, xCopy: "The US securities regulator (SEC) charged Example Corp. with misleading investors. The complaint covers reserve disclosures in annual filings." }, evidence, config).reasons, []);
  assert.ok(checkDraft({ ...good, xCopy: "SEC charged Example Corp. with misleading investors." }, evidence, config).reasons
    .includes("X copy uses an acronym without a plain description: SEC."));
});

test("prompt: posting guidance rules and structured move metadata", () => {
  for (const rule of ["At most three sentences", "if a non-everyday acronym is used, explain it in parentheses",
    "no link: the dispatch link is added at the end", "Never state anything the source text does not support",
    "a number of people, a sum of money, or a clear mismatch with a circulating claim", "\"move\"", "\"correctsCirculatingClaim\"", "\"scaleFigure\""]) {
    assert.ok(SYSTEM_PROMPT.includes(rule), rule);
  }
  for (const move of ["correction:", "scale:", "pattern:", "resource_gap:", "language_shift:", "missing_calculation:", "competing_statements:", "narrower_record:"]) {
    assert.ok(SYSTEM_PROMPT.includes(move), move);
  }
});

const NOW = Date.parse("2026-12-17T18:00:00Z");
const sourceText = (n) => "<html><body><p>The Ministry of Defence published document number " + n + " today with details.</p></body></html>";

function llmEnv(t, prompts) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url, init = {}) => {
    const m = url.match(/^https:\/\/www\.gov\.uk\/government\/news\/doc-(\d+)$/);
    if (m) return new Response(sourceText(m[1]), { headers: { "content-type": "text/html" } });
    if (url === "https://api.openai.com/v1/chat/completions") {
      const user = JSON.parse(init.body).messages.at(-1).content;
      prompts.push(user);
      const n = user.match(/doc-(\d+)/)[1];
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        title: "Defence document " + n + " published", summary: "Published.", paragraphs: ["Published."],
        xCopy: "The UK Ministry of Defence published document " + n + " today on defence procurement. The release sets out contract milestones through 2030.", move: "narrower_record", correctsCirculatingClaim: false, scaleFigure: "",
        claims: [{ claim: "Published.", quote: "published document number " + n + " today", sourceUrl: "https://www.gov.uk/government/news/doc-" + n }], limits: "" }) } }] });
    }
  });
  return { DB, env: { DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k", CADENCE_JSON: JSON.stringify({ draftsPerRun: 1, minStakesScore: 0 }) } };
}

test("draftLeads drafts the highest-tier fresh lead first and never a lead older than leadMaxAgeHours", async (t) => {
  const prompts = [];
  const { DB, env } = llmEnv(t, prompts);
  const add = (id, kind, title, hoursAgo) => DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, kind === "x" ? "x:wire" : "uk-mod", kind, "https://www.gov.uk/government/news/doc-" + id, "h" + id, title, new Date(NOW - hoursAgo * 3600_000).toISOString(), kind === "x" ? "https://x.com/wire/status/1" : null);
  add(1, "x", "Wire says the depot was empty", 30);
  add(2, "feed", "Routine guidance update", 0.1);
  add(3, "feed", "Contract worth £4.5bn awarded", 2);
  add(4, "x", "Wire says 3 sites closed", 1);
  const status = () => Object.fromEntries(DB.sql.prepare("SELECT id, status FROM leads").all().map((r) => [r.id, r.status]));
  await draftLeads(env, NOW);
  assert.deepEqual(status(), { 1: "new", 2: "new", 3: "new", 4: "drafted" }, "fresh circulating claim first");
  assert.match(prompts[0], /^CIRCULATING CLAIM \(an X post, not a source/);
  assert.match(prompts[0], /POSTED AT: https:\/\/x\.com\/wire\/status\/1/);
  await draftLeads(env, NOW);
  assert.equal(status()[3], "drafted", "then the scale lead, though older than the plain one");
  assert.match(prompts[1], /^LEAD \(pointer only, not a source\)/);
  await draftLeads(env, NOW);
  assert.deepEqual(status(), { 1: "new", 2: "drafted", 3: "drafted", 4: "drafted" }, "the 30-hour-old lead is never drafted");
  const payload = JSON.parse(DB.sql.prepare("SELECT payload FROM pipeline_items WHERE lead_id = 4").get().payload);
  assert.deepEqual(payload.priority, { tier: 4, move: "narrower_record", scale: null, correction: false, documents: 1 });
});

test("auto mode publishes the highest-tier fresh draft, newest first within a tier, and scores drafts saved before priorities", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url) => { if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 }); });
  let id = 0;
  const add = (slug, minutesAgo, extra) => {
    id++;
    const url = "https://www.justice.gov/opa/pr/" + slug;
    DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at, status) VALUES (?, 'doj', 'feed', ?, ?, ?, ?, 'drafted')").run(id, url, "h" + id, slug, new Date(NOW).toISOString());
    const article = { slug, title: "Court record " + slug, summary: "Summary.", date: "2026-12-08", paragraphs: ["Body."], sources: [{ title: "doj", url, text: "A federal court sentenced the defendant to prison following a Justice Department prosecution." }], xCopy: "A federal court sentenced the defendant to prison following a Justice Department prosecution. Court filings detail the underlying charges.", ...extra };
    const created = new Date(NOW - minutesAgo * 60_000).toISOString();
    DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES (?, ?, 'drafted', ?, ?, ?)").run(slug, id, JSON.stringify(article), created, created);
    DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 0, ?)").run(slug, JSON.stringify(article));
  };
  const env = { DB, POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true", CADENCE_JSON: JSON.stringify({ deployMinGapMinutes: 0, minStakesScore: 0 }) };
  add("stale-correction", 7 * 60, { priority: { tier: 1, move: "correction", scale: "9 people" } });
  add("newest-plain", 1, { priority: { tier: 4, move: "narrower_record", scale: null } });
  add("older-scale", 50, { priority: { tier: 2, move: "scale", scale: "$2 million" } });
  add("newer-scale", 20, { priority: { tier: 2, move: "scale", scale: "40 people" } });
  add("legacy-scale", 10, { xCopy: "A federal court ordered $750,000 in restitution in the fraud case. Prosecutors said victims lost funds over three years." });
  const order = [];
  for (let i = 0; i < 4; i++) {
    const report = await autoAdvance(env, NOW + i);
    order.push(report.published);
    DB.sql.prepare("UPDATE pipeline_items SET status = 'posted' WHERE status = 'published'").run();
  }
  assert.deepEqual(order, ["legacy-scale", "newer-scale", "older-scale", "newest-plain"]);
  assert.equal(DB.sql.prepare("SELECT status FROM pipeline_items WHERE slug = 'stale-correction'").get().status, "drafted", "older than draftMaxAgeHours stays unpublished");
});

test("draftFromEvidence labels a feed lead as a pointer and an X lead as the circulating claim", async (t) => {
  const prompts = [];
  strictFetch(t, async (url, init = {}) => {
    if (url === "https://api.openai.com/v1/chat/completions") { prompts.push(JSON.parse(init.body).messages); return Response.json({ choices: [{ message: { content: "{}" } }] }); }
  });
  const env = { LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k" };
  const item = { finalUrl: SRC, fetchedAt: "2026-12-17T12:00:00Z", text: "Source." };
  await draftFromEvidence(env, { kind: "feed", title: "Feed title", url: SRC }, [item]);
  await draftFromEvidence(env, { kind: "x", title: "Claim text", url: SRC, via: "https://x.com/a/status/2" }, [item]);
  assert.equal(prompts[0][0].content, SYSTEM_PROMPT);
  assert.match(prompts[0].at(-1).content, /^LEAD \(pointer only, not a source\): Feed title\n/);
  assert.match(prompts[1].at(-1).content, /^CIRCULATING CLAIM \(an X post, not a source; .*\): Claim text\nPOSTED AT: https:\/\/x\.com\/a\/status\/2\n/);
});
