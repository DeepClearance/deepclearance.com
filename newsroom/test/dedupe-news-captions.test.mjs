import test from "node:test";
import assert from "node:assert/strict";
import { d1 } from "./helpers.mjs";
import { canonicalUrl, documentFrequency, duplicateOf, nearDuplicateReason, postedDuplicateOf, seriesKey, storeLead, urlKey } from "../pipeline/dedup.mjs";
import { roboticCaptionReason } from "../pipeline/quality.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { SYSTEM_PROMPT } from "../pipeline/draft.mjs";

const NOW = Date.parse("2026-12-18T15:00:00Z");
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600_000).toISOString();

// Titles from the live site's RSS, used as the newsroom's own headline history.
const CORPUS = ["Arsenal Forces Veterans Badge Application Form", "Detailed guidance, regulations and rules",
  "Detailed Guidance, Regulations and Rules: MOD Statistics Policies", "Detailed Guidance: Women in Finance Charter",
  "Distribution of Child Sexual Abuse Material Nets 17-Year Prison Sentence",
  "Docket Number Not Provided in Source: Minnesota Man Pleads Guilty to Receipt and Possession of Child Sexual Abuse Material",
  "Dsa 03.ome Part 1: Ome Acquisition", "Dsa 03.OME Part 2: In-Service and Operational Safety Management of OME",
  "Fishing Opportunities Agreement Between EU and United Kingdom for 2027", "GAO Report: Medicare Payment Rates",
  "Gao Report On Domestic Generic Drug Manufacturing", "GAO Report: SBA Disaster Loans", "H.R.11270: Farm, Food, and National Security Act of 2026",
  "MAA Regulatory Notices (RN)", "PRESIDENTIAL MESSAGE ON WRIGHT BROTHERS DAY", "The European Commission Press Corner",
  "The Government Financial Reporting Manual: 2027-28", "A North Carolina Man Sentenced to 4 Years in Prison for Distributing Videos",
  "Block Inc. Agrees to $964M Penalty Following Anti-Money Laundering Compliance Failures",
  "CFTC Staff Removes Annual Affirmation Requirement from No-Action Position for Certain Commodity Pool Operators",
  "OCC Reports Mortgage Performance for Third Quarter of 2026", "DAILY PRESS BRIEFING BY THE OFFICE OF THE SPOKESPERSON FOR THE SECRETARY-GENERAL",
  "Daniel Edmund Duggan Extradited to the United States to Face Charges", "Dpartment of Justice Reaches Agreement with Louisiana on Unlawful Detention",
  "Fed Proposes Updates to Banking Regulations to Reflect Economic Changes", "FTC, DOJ Issue Antitrust Policy Statement on ‘Reverse Acquihires’",
  "Greek Shipping Company Sentenced to Pay $2 Million Fine for Concealing Discharges of Oily Waste into Ocean",
  "Congressional Bill H.R. 185 Vetoed", "Security Council Meeting: Middle East Tensions", "SEC Obtains Final Judgment Against Hans K. Hernandez",
  "TF RAID Project Harrison: D4NA Industry Challenge Notice", "FAA Has Yet to Address Safety Concerns Related to Severe Weather",
  "Helicopter Engine Exhaust Emission Sampling", "International Visits Control Office Documentation",
  "DEMAT: The Dematerialisation Market Action Taskforce", "SEC Obtains Final Consent Judgments in Alleged Real Estate Fund Fraud",
  "UN Rights Chief Warns of Humanitarian Catastrophe in Besieged Taiz", "Exchange of Letters on CPI Inflation", "OCC Enforcement Actions for December 2026",
  "War Pension Scheme Overview", "SEC Obtains Partial Judgment by Consent Against Former CFO Michael Senzaki",
  "Justice Department and Federal Trade Commission Issue Joint Statement on the HSR Reportability of Reverse Acquihires",
  "Justice Department Announces Sentencing of 3 Illegal Aliens from Mexico", "Lawsuit Settlement: Marathon Pipe Line Agrees to Pay More Than $7M Penalty",
  "Limited Humanitarian Access in South Sudan as $1.9 Billion Appeal Launches", "The 10304th Meeting of the Security Council",
  "The Security Council Emphasizes Need to Fully Implement Historic Resolution", "Cuban National Sentenced for International Alien Smuggling",
  "Falklands veterans deaths stats", "Gulf conflict veterans deaths statistics", "Haiti: 30,000 displaced in 2 weeks due to violence",
  "Bhutan certified malaria-free by WHO", "H.R. 1520 Signed into Law", "Congressional Bill H.R. 4624 Signed into Law",
  "HM Treasury and Financial Conduct Authority Performance Reviews", "HM Treasury and Prudential Regulation Authority Performance Reviews",
  "Causes of Deaths Among UK Armed Forces Veterans of the Falklands Campaign", "Causes of Deaths Among UK Veterans of the 1990/91 Gulf Conflict",
  "Indian National Charged with Smuggling 5 Aliens", "Justice Department Opens Investigations of Passaic and Paterson Police Departments"];
const freq = documentFrequency(CORPUS);

test("urlKey folds scheme, www, trailing slash, anchors, tracking, index pages and AMP copies", () => {
  const key = urlKey("https://www.gov.uk/government/publications/dsa03-ome-part-1-ome-acquisition");
  for (const variant of [
    "http://www.gov.uk/government/publications/dsa03-ome-part-1-ome-acquisition",
    "https://gov.uk/government/publications/dsa03-ome-part-1-ome-acquisition/",
    "https://WWW.GOV.UK/government/publications/dsa03-ome-part-1-ome-acquisition/?utm_source=x&utm_medium=feed#content",
    "https://www.gov.uk/government/publications/dsa03-ome-part-1-ome-acquisition/index.html",
    "https://www.gov.uk/government/publications/dsa03-ome-part-1-ome-acquisition/amp",
  ]) assert.equal(urlKey(variant), key, variant);
  assert.notEqual(urlKey("https://www.gov.uk/government/publications/dsa03-ome-part-2-in-service"), key);
  // canonicalUrl keeps its documented form (scheme kept).
  assert.equal(canonicalUrl("https://WWW.sec.gov/news/x/?utm_source=a&b=2#top"), "https://sec.gov/news/x?b=2");
});

test("storeLead drops the same page seen over http, and a later part of a series already seen", async () => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = { DB };
  const lead = (url, title) => ({ sourceId: "uk-mod", kind: "feed", url, title, summary: "", publishedAt: iso(1) });
  assert.ok(await storeLead(env, lead("https://www.gov.uk/government/news/alpha-review", "Alpha review of defence procurement"), NOW));
  assert.equal(await storeLead(env, lead("http://gov.uk/government/news/alpha-review/", "Wholly different wording for the same page"), NOW), null);
  assert.ok(await storeLead(env, lead("https://www.gov.uk/government/publications/dsa03-ome-part-2", "DSA 03.OME Part 2: In-Service and Operational Safety Management of OME"), NOW));
  assert.equal(await storeLead(env, lead("https://www.gov.uk/government/publications/dsa03-ome-part-1", "DSA 03.OME Part 1: OME Acquisition"), NOW), null);
  assert.ok(await storeLead(env, lead("https://www.gov.uk/government/news/beta", "Beta report on housing"), NOW));
});

test("seriesKey groups parts of one document series", () => {
  assert.equal(seriesKey("Dsa 03.ome Part 1: Ome Acquisition"), "dsa 03 ome");
  assert.equal(seriesKey("Dsa 03.OME Part 2: In-Service and Operational Safety Management of OME"), "dsa 03 ome");
  assert.equal(seriesKey("GAO Report: SBA Disaster Loans"), null);
});

test("near-duplicates found on @deepclearance on 17-18 December are caught", () => {
  const dup = (a, b) => nearDuplicateReason(a, b, freq);
  assert.match(dup({ title: "Detailed guidance, regulations and rules", url: "https://www.gov.uk/government/publications/service-leavers-pack" },
    { title: "Detailed guidance, regulations and rules", url: "https://www.gov.uk/government/publications/home-guard-service-questionnaire" }), /same headline/);
  assert.match(dup({ title: "Dsa 03.ome Part 1: Ome Acquisition" },
    { title: "Dsa 03.OME Part 2: In-Service and Operational Safety Management of OME" }), /multi-part series/);
  assert.match(dup({ title: "Justice Department and Federal Trade Commission Issue Joint Statement on the HSR Reportability of Reverse Acquihires", url: "https://www.justice.gov/opa/pr/x" },
    { title: "FTC, DOJ Issue Antitrust Policy Statement on ‘Reverse Acquihires’", url: "https://www.ftc.gov/news-events/y" }), /reverse, acquihire/);
  assert.match(dup({ title: "Different headline", url: "http://www.justice.gov/opa/pr/story/" },
    { title: "Another headline", url: "https://justice.gov/opa/pr/story" }), /same source URL/);
});

test("distinct stories are not treated as duplicates", () => {
  const dup = (a, b) => nearDuplicateReason({ title: a }, { title: b }, freq);
  assert.equal(dup("Distribution of Child Sexual Abuse Material Nets 17-Year Prison Sentence",
    "Docket Number Not Provided in Source: Minnesota Man Pleads Guilty to Receipt and Possession of Child Sexual Abuse Material"), null);
  assert.equal(dup("SEC Obtains Final Judgment Against Hans K. Hernandez", "SEC Obtains Partial Judgment by Consent Against Former CFO Michael Senzaki"), null);
  assert.equal(dup("HM Treasury and Financial Conduct Authority Performance Reviews", "HM Treasury and Prudential Regulation Authority Performance Reviews"), null);
  assert.equal(dup("Causes of Deaths Among UK Armed Forces Veterans of the Falklands Campaign", "Causes of Deaths Among UK Veterans of the 1990/91 Gulf Conflict"), null);
  assert.equal(dup("Congressional Bill H.R. 1520 Signed into Law", "Congressional Bill H.R. 4624 Signed into Law"), null);
  assert.equal(dup("Defence document 3 published", "Defence document 4 published"), null);
});

async function seed(DB, rows) {
  let id = 0;
  for (const row of rows) {
    id++;
    DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at, status) VALUES (?, ?, 'feed', ?, ?, ?, ?, 'drafted')")
      .run(id, row.source ?? "uk-mod", row.url, "h" + id, row.leadTitle ?? row.title, iso(row.hoursAgo ?? 2));
    const article = { slug: row.slug, title: row.title, sources: [{ url: row.url }] };
    DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.slug, id, row.status, JSON.stringify(article), iso(row.hoursAgo ?? 2), iso(row.hoursAgo ?? 2));
    DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 1, ?)").run(row.slug, JSON.stringify(article));
  }
}

test("duplicateOf compares a new draft with stories drafted or published in the 48-hour window only", async () => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  await seed(DB, CORPUS.slice(0, 0));
  for (const [i, title] of CORPUS.entries()) {
    DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at) VALUES (?, 'x', 'feed', ?, ?, ?, ?)")
      .run(1000 + i, "https://example.gov/c/" + i, "c" + i, title, iso(200));
  }
  await seed(DB, [
    { slug: "dsa-03-ome-part-2", title: "Dsa 03.OME Part 2: In-Service and Operational Safety Management of OME", url: "https://www.gov.uk/government/publications/dsa03-ome-part-2", status: "posted", hoursAgo: 4 },
    { slug: "old-story", title: "FTC, DOJ Issue Antitrust Policy Statement on ‘Reverse Acquihires’", url: "https://www.ftc.gov/a", status: "posted", hoursAgo: 60 },
  ]);
  const env = { DB };
  const hit = await duplicateOf(env, { title: "Dsa 03.ome Part 1: Ome Acquisition", url: "https://www.gov.uk/government/publications/dsa03-ome-part-1" }, NOW);
  assert.equal(hit?.slug, "dsa-03-ome-part-2");
  assert.equal(await duplicateOf(env, { title: "Justice Department and Federal Trade Commission Issue Joint Statement on the HSR Reportability of Reverse Acquihires", url: "https://www.justice.gov/b" }, NOW), null,
    "outside the 48-hour window");
  assert.equal(await duplicateOf(env, { title: "Dsa 03.ome Part 1: Ome Acquisition" }, NOW, { exceptSlug: "dsa-03-ome-part-2" }), null, "a story is not its own duplicate");
});

test("send guard: a second dispatch of the same story already posted on X is found; a failed send is not", async () => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  await seed(DB, [
    { slug: "ftc-reverse-acquihires", title: "FTC, DOJ Issue Antitrust Policy Statement on ‘Reverse Acquihires’", url: "https://www.ftc.gov/news/a", status: "posted" },
    { slug: "doj-reverse-acquihires", title: "Justice Department and Federal Trade Commission Issue Joint Statement on the HSR Reportability of Reverse Acquihires", url: "https://www.justice.gov/opa/pr/b", status: "published" },
    { slug: "hans-hernandez", title: "SEC Obtains Final Judgment Against Hans K. Hernandez", url: "https://www.sec.gov/h", status: "published" },
  ]);
  for (const [i, title] of CORPUS.entries()) {
    DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at) VALUES (?, 'x', 'feed', ?, ?, ?, ?)")
      .run(1000 + i, "https://example.gov/c/" + i, "c" + i, title, iso(200));
  }
  const stamp = new Date(NOW - 3600_000).toISOString().slice(0, 19).replace("T", " ");
  DB.sql.prepare("INSERT INTO x_distribution (slug, revision, status, post_id, updated_at) VALUES ('ftc-reverse-acquihires', 1, 'posted', '1', ?)").run(stamp);
  const env = { DB };
  const dup = await postedDuplicateOf(env, "doj-reverse-acquihires", NOW);
  assert.equal(dup?.slug, "ftc-reverse-acquihires");
  assert.equal(await postedDuplicateOf(env, "hans-hernandez", NOW), null);
  DB.sql.prepare("UPDATE x_distribution SET status = 'failed'").run();
  assert.equal(await postedDuplicateOf(env, "doj-reverse-acquihires", NOW), null, "a send that failed never reached X");
});

test("robotic captions from 18 December are rejected", () => {
  const bad = [
    "The bill was introduced to the House on 2026-12-09, according to the Congress website. The latest action was a motion to commit to Senate Committee on Agriculture, Nutrition, and Forestry.",
    "The European Commission issued a press release. It is on their website. The release is dated 18 December 2026.",
    "The President's message on Wright Brothers Day honors the Wright brothers. The message notes their achievement came after over a thousand glider tests.",
    "The UK Ministry of Defence published guidance on safety management of ordnance, munitions and explosives. It was last updated on 18 December 2026. The guidance has 29 chapters.",
    "The UK government published a financial reporting manual. It has 164 pages. The manual is for the preparation of financial statements.",
    "The service leavers' guide provides information and advice for personnel leaving regular service.",
    "The Home Guard service questionnaire is available. It was last updated on 18 December 2026.",
  ];
  for (const text of bad) assert.ok(roboticCaptionReason(text), text);
});

test("newsroom-style captions pass the robotic check", () => {
  const good = [
    "A Washington State man was sentenced to 17 years in prison for distributing and receiving child sexual abuse material, according to the US Department of Justice.",
    "The EU and UK agreed on fishing opportunities worth over €1.55 billion. The agreement covers 93 total allowable catches.",
    "The US Government Accountability Office found that 90% of US prescriptions are for generic drugs, but the US relies heavily on foreign suppliers. Less than a quarter of selected generic drug suppliers are in the US.",
    "Medicare paid over 10,000 clinicians $94 billion in 2024.",
    "European Union digital regulators hit TikTok with a record fine of 1.9 billion euros on Thursday for the platform's addictive design.",
    "The House took up the farm bill on Dec. 9. The latest action sent it to the Senate agriculture committee.",
    "Bank of England holds interest rates at 4% in surprise move.",
  ];
  for (const text of good) assert.equal(roboticCaptionReason(text), null, text);
});

test("checkDraft blocks a robotic X caption", () => {
  const config = { primaryDomains: ["congress.gov"], blocklist: [] };
  const url = "https://www.congress.gov/bill/119th-congress/house-bill/11270";
  const evidence = [{ url, finalUrl: url, ok: true, status: 200, fetchedAt: iso(1), sha256: "x", text: "Introduced in House 12/09/2026 Farm, Food, and National Security Act of 2026" }];
  const draft = { slug: "farm-bill", title: "H.R.11270: Farm, Food, and National Security Act of 2026", summary: "The bill was introduced in the House.",
    paragraphs: ["The bill was introduced in the House."], xCopy: "The bill was introduced to the House on 2026-12-09, according to the Congress website. The latest action was a motion to commit to Senate Committee on Agriculture.",
    claims: [{ claim: "Introduced", quote: "Introduced in House 12/09/2026", sourceUrl: url }] };
  const result = checkDraft(draft, evidence, config);
  assert.ok(result.reasons.some((r) => r.startsWith("Robotic X copy")), JSON.stringify(result.reasons));
});

test("drafting prompt asks for newsroom wire copy", () => {
  for (const rule of ["newsroom wire copy", "Never write an ISO date", "according to the Congress website", "Active voice"]) {
    assert.ok(SYSTEM_PROMPT.includes(rule), rule);
  }
});
