import assert from "node:assert/strict";
import test from "node:test";
import { runPipeline, autoAdvance } from "../pipeline/run.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { loadConfig } from "../pipeline/config.mjs";
import { gate } from "../pipeline/scheduler.mjs";
import { chooseSlug, cleanTitle, fillerReason, isPlaceholderTitle, slugFromTitle } from "../pipeline/quality.mjs";
import { d1, strictFetch, tokenKey, bridgeEnv } from "./helpers.mjs";

const DAY = 86400_000;
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// Runs the gate on a cron grid. A post is recorded latencyMs after its tick, as the live
// x_distribution.updated_at is written when the X call returns, not at the tick itself.
async function simulate({ cronMinutes, latencyMs, cadence }) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = { DB, ...(cadence ? { CADENCE_JSON: JSON.stringify(cadence) } : {}) };
  const start = Date.parse("2026-12-15T00:00:00Z");
  const times = [];
  for (let at = start; at < start + 4 * DAY; at += cronMinutes * 60_000) {
    if (await gate(env, at + 5_000, "auto")) continue;
    const t = at + latencyMs;
    times.push(t);
    await DB.prepare("INSERT INTO x_distribution (slug, revision, status, updated_at) VALUES (?, 1, 'posted', ?)").bind("p" + times.length, sqlTime(t)).run();
  }
  const tail = times.filter((t) => t >= start + 2 * DAY);
  const gaps = tail.map((t, i) => (i ? Math.round((t - tail[i - 1]) / 60_000) : 0)).slice(1);
  const perDay = [2, 3].map((d) => times.filter((t) => t >= start + d * DAY && t < start + (d + 1) * DAY).length);
  return { perDay, maxGap: Math.max(...gaps), hours: new Set(tail.map((t) => new Date(t).getUTCHours())).size };
}

test("cadence: one post every 24 minutes around the clock, about 60 a day, no overnight gap", async () => {
  for (const latencyMs of [10_000, 70_000, 150_000]) {
    const result = await simulate({ cronMinutes: 6, latencyMs });
    for (const n of result.perDay) assert.ok(n >= 59 && n <= 60, "posts a day: " + result.perDay);
    assert.ok(result.maxGap <= 30, "largest gap " + result.maxGap + " minutes");
    assert.equal(result.hours, 24, "posts in every hour of the day");
  }
});

test("cadence: the old settings on the 10-minute cron gave 45 a day with a 5-hour overnight gap", async () => {
  const old = await simulate({ cronMinutes: 10, latencyMs: 70_000, cadence: { minGapMinutes: 10, quietHoursUtc: [4, 9], offPeakGapMultiplier: 2 } });
  assert.deepEqual(old.perDay, [45, 45]);
  assert.ok(old.maxGap >= 300, "overnight gap " + old.maxGap);
});

test("placeholder titles: blank, punctuation-only and placeholder words are rejected", () => {
  for (const title of ["...", "", "   ", "-", "—", "…", "Untitled", "untitled.", "TBD", null, undefined]) {
    assert.equal(isPlaceholderTitle(title), true, JSON.stringify(title));
  }
  for (const title of ["MacDill Air Force Base Bomber Arrested", "H.R. 185 Vetoed"]) assert.equal(isPlaceholderTitle(title), false, title);
  assert.equal(cleanTitle(": SEC Approves 2027 PCAOB Budget"), "SEC Approves 2027 PCAOB Budget");
});

test("filler: stats calendars, pre-release lists, firing times, transparency returns and homepages", () => {
  const filler = [
    { url: "https://www.gov.uk/government/statistics/announcements/quarterly-service-personnel-statistics-1-october-2027", title: "Quarterly service personnel statistics: 1 October 2027" },
    { url: "https://www.gov.uk/government/statistics/defence-statistics-pre-release-access-list", title: "MOD statistics pre-release access list" },
    { url: "https://www.gov.uk/government/publications/scotland-firing-times", title: "Scotland firing times" },
    { url: "https://www.gov.uk/government/publications/hm-treasury-ministerial-overseas-travel-and-meetings-july-to-september-2026", title: "HM Treasury: ministerial overseas travel and meetings, July to September 2026" },
    { url: "https://www.gov.uk/government/publications/hm-treasury-senior-officials-business-expenses-hospitality-and-meetings-july-to-september-2026", title: "HM Treasury senior officials' business expenses" },
    { url: "https://www.gov.uk/", title: "Welcome to GOV.UK" },
    { url: "https://www.sec.gov", title: "SEC.gov" },
  ];
  for (const lead of filler) assert.ok(fillerReason(lead), lead.url);
  const news = [
    { url: "https://www.justice.gov/opa/pr/macdill-air-force-base-bomber-arrested", title: "MacDill Air Force Base Bomber Arrested" },
    { url: "https://www.gao.gov/products/gao-27-108922", title: "GAO Reports on USPS ZIP Code Changes" },
    { url: "https://www.gov.uk/government/news/virtual-simulation-training-for-uk-armed-forces-extended-to-2030", title: "Virtual simulation training extended" },
    { url: "https://www.cftc.gov/PressRoom/PressReleases/9336-26", title: "CFTC Announces Semiweekly Publication of the COT Report" },
  ];
  for (const lead of news) assert.equal(fillerReason(lead), null, lead.url);
});

const config = loadConfig({});
const SRC = "https://www.sec.gov/newsroom/press-releases/2026-1";
const evidence = [{ url: SRC, finalUrl: SRC, ok: true, status: 200, fetchedAt: "2026-11-26T19:00:00.000Z", sha256: "f".repeat(64),
  text: "The Securities and Exchange Commission today charged Example Corp. with misleading investors about its reserves." }];
const good = { slug: "sec-charges-example-corp", title: "SEC charges Example Corp. over reserve disclosures", summary: "An SEC complaint filed today.",
  paragraphs: ["The SEC complaint says..."], xCopy: "The US securities regulator charged Example Corp. with misleading investors about its reserves, according to its press release.",
  claims: [{ claim: "The SEC charged Example Corp.", quote: "today charged Example Corp. with misleading investors", sourceUrl: SRC }] };

test("guardrails block placeholder titles and X copy that links to a homepage", () => {
  assert.equal(checkDraft(good, evidence, config).ok, true);
  assert.match(checkDraft({ ...good, title: "..." }, evidence, config).reasons.join(), /Placeholder title/);
  assert.match(checkDraft({ ...good, xCopy: "Scotland firing times on https://www.gov.uk/" }, evidence, config).reasons.join(), /homepage/);
});

test("slugs: model slugs that do not read like the headline are replaced by the headline slug", () => {
  const cases = [
    ["hmacdill-air-force-base-bomber-arrested", "MacDill Air Force Base Bomber Arrested", "macdill-air-force-base-bomber-arrested"],
    ["h20-leaders-summit", "President Trump Delivers Lasting Wins at G20 Leaders' Summit", "president-trump-delivers-lasting-wins-at-g20-leaders-summit"],
    ["hypertext-lead", "The United States Calls for a More Member-Driven World Trade Organization", "the-united-states-calls-for-a-more-member-driven-world-trade-organization"],
    ["hypertext-link", "Virtual Simulation Training for UK Armed Forces Extended to 2030", "virtual-simulation-training-for-uk-armed-forces-extended-to-2030"],
    ["hugh-statistics-announcement", "Training and Exercise Deaths in the UK Armed Forces", "training-and-exercise-deaths-in-the-uk-armed-forces"],
    ["hod-mod-statistics-pre-release-access", "MOD Statistics Pre-Release Access List", "mod-statistics-pre-release-access-list"],
    ["housing-service-personnel", "Quarterly Service Personnel Statistics", "quarterly-service-personnel-statistics"],
    ["housing-local-services", "SEC charges Example Corp.", "sec-charges-example-corp"],
  ];
  for (const [model, title, want] of cases) assert.equal(chooseSlug(model, title), want, model);
  assert.equal(chooseSlug("sec-charges-example-corp", good.title), "sec-charges-example-corp", "a matching model slug is kept");
  assert.equal(chooseSlug("doral-declaration", "Doral Declaration"), "doral-declaration");
  const long = slugFromTitle("Federal Court of Appeals Affirms Former Cuban Military Sergeant's Fraud and Money Laundering Convictions");
  assert.ok(long.length <= 80 && !long.endsWith("-") && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(long), long);
});

const modFeed = (items) => "<feed>" + items.map(([title, url]) =>
  "<entry><title>" + title + "</title><link href=\"" + url + "\"/><updated>" + new Date(Date.now() - 3600_000).toISOString() + "</updated></entry>").join("") + "</feed>";

async function envFor(t, items, reply) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url) => {
    if (url === "https://feeds.example.gov/mod.atom") return new Response(modFeed(items), { headers: { "content-type": "application/atom+xml" } });
    if (items.some(([, u]) => u === url)) return new Response("<html><body><p>The Ministry of Defence published the document today with details.</p></body></html>", { headers: { "content-type": "text/html" } });
    if (url === "https://api.openai.com/v1/chat/completions") return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 });
  });
  return { DB, env: { ...bridgeEnv, DB, SOURCES_JSON: JSON.stringify([{ id: "uk-mod", kind: "feed", url: "https://feeds.example.gov/mod.atom" }]),
    LEAD_ACCOUNTS_JSON: "[]", LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k", X_TOKEN_KEY: tokenKey(), CADENCE_JSON: JSON.stringify({ minStakesScore: 0 }) } };
}

test("pipeline: routine notices and homepage links never become leads; a bad model slug is replaced", async (t) => {
  const news = "https://www.gov.uk/government/news/virtual-simulation-training-for-uk-armed-forces-extended-to-2030";
  const { env, DB } = await envFor(t, [
    ["Accredited official statistics announcement: Quarterly service personnel statistics", "https://www.gov.uk/government/statistics/announcements/quarterly-service-personnel-statistics-1-october-2027"],
    ["MOD statistics pre-release access list", "https://www.gov.uk/government/statistics/defence-statistics-pre-release-access-list"],
    ["Scotland firing times", "https://www.gov.uk/government/publications/scotland-firing-times"],
    ["GOV.UK", "https://www.gov.uk/"],
    ["Virtual simulation training for UK armed forces extended to 2030", news],
  ], { slug: "hypertext-link", title: "Virtual Simulation Training for UK Armed Forces Extended to 2030", summary: "The MOD extended the contract.",
    paragraphs: ["The Ministry of Defence published the document today with details."], xCopy: "The UK Ministry of Defence extended its virtual simulation training contract through 2030. The agreement keeps the training platform in service across military units.",
    claims: [{ claim: "Published today.", quote: "The Ministry of Defence published the document today", sourceUrl: news }], limits: "" });
  const report = await runPipeline(env, Date.now());
  assert.equal(report.monitor.newLeads, 1);
  assert.equal(report.monitor.filler, 4);
  const slugs = DB.sql.prepare("SELECT slug FROM pipeline_items").all();
  assert.deepEqual(slugs.map((r) => r.slug), ["virtual-simulation-training-for-uk-armed-forces-extended-to-2030"]);
});

test("pipeline: a draft titled ... is blocked", async (t) => {
  const news = "https://www.gov.uk/government/news/recruit-trainee-survey";
  const { env, DB } = await envFor(t, [["Recruit trainee survey", news]],
    { slug: "housing-local-services", title: "...", summary: "The MOD published a survey announcement.",
      paragraphs: ["The Ministry of Defence published the document today with details."], xCopy: "MOD published a survey.",
      claims: [{ claim: "Published today.", quote: "The Ministry of Defence published the document today", sourceUrl: news }], limits: "" });
  const report = await runPipeline(env, Date.now());
  assert.equal(report.draft.drafted, 0);
  assert.equal(report.draft.blocked, 1);
  assert.equal(DB.sql.prepare("SELECT status FROM pipeline_items").get().status, "blocked");
  assert.match(DB.sql.prepare("SELECT reasons FROM pipeline_items").get().reasons, /Missing title|Placeholder title/);
});

test("auto mode skips filler and placeholder drafts made before the checks, and publishes the next good one", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url) => { if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 }); });
  const now = Date.now();
  const stamp = new Date(now - 60_000).toISOString();
  const add = (id, slug, title, url, created) => {
    DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at, status) VALUES (?, 'uk-mod', 'feed', ?, ?, ?, ?, 'drafted')").run(id, url, "h" + id, title, stamp);
    const article = { slug, title, summary: "Summary.", date: "2026-12-08", paragraphs: ["Body."], sources: [{ title: "uk-mod", url, text: "Federal prosecutors announced an arrest following an investigation into the base incident." }], xCopy: "Federal prosecutors announced an arrest following an investigation into the base incident. Court filings outline the charges brought in federal district court." };
    DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES (?, ?, 'drafted', ?, ?, ?)").run(slug, id, JSON.stringify(article), created, created);
    DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 0, ?)").run(slug, JSON.stringify(article));
  };
  add(1, "macdill-air-force-base-bomber-arrested", "MacDill Air Force Base Bomber Arrested", "https://www.justice.gov/opa/pr/macdill-air-force-base-bomber-arrested", new Date(now - 300_000).toISOString());
  add(2, "housing-local-services-2", "...", "https://www.gov.uk/government/news/some-real-story", new Date(now - 200_000).toISOString());
  add(3, "hazard-notices-scotland", "Hazard Notices for Scotland Firing Ranges", "https://www.gov.uk/government/publications/scotland-firing-times", new Date(now - 100_000).toISOString());
  const report = await autoAdvance({ DB, POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true", CADENCE_JSON: JSON.stringify({ minStakesScore: 0 }) }, now);
  assert.equal(report.published, "macdill-air-force-base-bomber-arrested");
  assert.deepEqual([...report.fillerSkipped].sort(), ["hazard-notices-scotland", "housing-local-services-2"]);
  const statuses = Object.fromEntries(DB.sql.prepare("SELECT slug, status FROM pipeline_items").all().map((r) => [r.slug, r.status]));
  assert.deepEqual(statuses, { "macdill-air-force-base-bomber-arrested": "published", "housing-local-services-2": "blocked", "hazard-notices-scotland": "blocked" });
});
