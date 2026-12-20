import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { substanceReason, govukReferenceReason, fillerReason } from "../pipeline/quality.mjs";
import { fetchEvidence, pressCornerApiUrl, isAppShell } from "../pipeline/evidence.mjs";
import { modelSkipReason, SYSTEM_PROMPT } from "../pipeline/draft.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { loadConfig } from "../pipeline/config.mjs";
import { draftLeads } from "../pipeline/run.mjs";
import { d1, strictFetch } from "./helpers.mjs";

// The six low-substance @deepclearance posts of 18 December 2026 (05:24-10:54 Paramaribo), verbatim.
const BAD_POSTS = [
  { id: "2133904170176442719", url: "https://ec.europa.eu/commission/presscorner/detail/en/mex_26_2882",
    title: "The European Commission Press Corner",
    xCopy: "The European Commission issued a press release. It is on their website. The release is dated 18 December 2026." },
  { id: "2133917781116776817", url: "https://www.gov.uk/government/publications/service-leavers-pack",
    title: "Detailed guidance, regulations and rules",
    xCopy: "The service leavers' guide provides information and advice for personnel leaving regular service." },
  { id: "2133840839332020447", url: "https://www.gov.uk/government/publications/armed-forces-veterans-badge-application-form",
    title: "Arsenal Forces Veterans Badge Application Form",
    xCopy: "The Ministry of Defence has a form for applying for an armed forces veterans badge by post. It is currently unavailable due to maintenance." },
  { id: "2133846879943188567", url: "https://www.gov.uk/government/publications/home-guard-service-questionnaire",
    title: "Detailed guidance, regulations and rules",
    xCopy: "The Home Guard service questionnaire is available. It was last updated on 18 December 2026." },
  { id: "2133873996835782684", url: "https://www.gov.uk/government/publications/government-financial-reporting-manual-2027-28",
    title: "The Government Financial Reporting Manual: 2027-28",
    xCopy: "The UK government published a financial reporting manual. It has 164 pages." },
  { id: "2133923821681844492", url: "https://www.gov.uk/government/publications/dsa03-ome-part-2-in-service-and-operational-safety-management-of-ome",
    title: "Dsa 03.OME Part 2: In-Service and Operational Safety Management of OME",
    xCopy: "The UK Ministry of Defence published guidance on safety management of ordnance, munitions and explosives. The guidance has 29 chapters." },
];

// Recent good dispatches from deepclearance.com, as published (title, summary, body).
const GOOD_POSTS = [
  { slug: "greek-shipping", url: "https://www.justice.gov/opa/pr/greek-shipping", title: "Greek Shipping Company Sentenced to Pay $2 Million Fine for Concealing Discharges of Oily Waste into Ocean",
    summary: "A Greek vessel management company has been sentenced to pay a $2 million fine for violating the Act to Prevent Pollution from Ships.",
    paragraphs: ["A vessel operating company pleaded guilty to charges stemming from the discharge of oily waste into the sea."] },
  { slug: "taiz", url: "https://news.un.org/en/story/2026/12/taiz", title: "UN Rights Chief Warns of Humanitarian Catastrophe in Besieged Taiz",
    summary: "The UN human rights chief has warned of a humanitarian catastrophe in Yemen's Taiz City, where one million people are trapped in a war zone", paragraphs: [] },
  { slug: "sec-hernandez", url: "https://www.sec.gov/enforcement-litigation/litigation-releases/lr-hernandez", title: "SEC Obtains Final Judgment Against Hans K. Hernandez",
    summary: "The SEC obtained a final judgment against Hans K. Hernandez, a former investment adviser representative, for perpetrating a cherry-picking scheme", paragraphs: [] },
  { slug: "sec-houston", url: "https://www.sec.gov/enforcement-litigation/litigation-releases/lr-26721", title: "SEC Obtains Final Consent Judgments in Alleged Real Estate Fund Fraud",
    summary: "The SEC obtained final consent judgments against Saumil Thakkar, Poorvesh Thakkar, and related entities in an alleged real estate fund fraud", paragraphs: [] },
  { slug: "occ-mortgages", url: "https://www.occ.gov/news-issuances/news-releases/2026/nr-occ-2026-117.html", title: "OCC Reports Mortgage Performance for Third Quarter of 2026",
    summary: "The OCC reported that 97.7% of mortgages were current and performing at the end of the third quarter of 2026",
    paragraphs: ["The OCC Mortgage Metrics Report, Third Quarter 2026 showed that 97.7% of mortgages included in the report were current and performing at the end of the quarter, an increase from 97.4% in 2025."] },
  { slug: "haiti", url: "https://news.un.org/en/story/2026/12/haiti", title: "Haiti: Over 30,000 Displaced in Two Weeks",
    summary: "More than 30,000 people have fled violence by gangs and security forces in the Port-au-Prince area since 30 November",
    paragraphs: ["According to preliminary UN figures, the number displaced has nearly doubled since 13 December, when close to 17,000 were driven from their homes."] },
  { slug: "block", url: "https://www.justice.gov/opa/pr/block-inc", title: "Block Inc. Agrees to $964M Penalty Following Anti-Money Laundering Compliance Failures",
    summary: "Block Inc. has agreed to a $964 million penalty for violating the Bank Secrecy Act by willfully failing to maintain an effective anti-money laundering program", paragraphs: [] },
  { slug: "harrison", url: "https://www.gov.uk/government/publications/tf-raid-project-harrison-d4na-industry-challenge-notice",
    title: "TF RAID Project Harrison: D4NA Industry Challenge Notice",
    summary: "The Rapid AI Delivery Taskforce is inviting UK industry to explore technologies for Degree 4 Navigational Autonomy for uncrewed maritime platforms",
    paragraphs: [], govukFormat: "guidance", govukFirstPublishedAt: "2026-12-17T13:59:27+00:00", fetchedAt: "2026-12-17T14:21:20Z" },
];

test("substance floor blocks all six low-substance posts of 18 December", () => {
  for (const post of BAD_POSTS) assert.ok(substanceReason(post), post.id + " " + post.xCopy);
});

test("substance floor blocks the same drafts at the guardrail stage", () => {
  const config = loadConfig({});
  for (const post of BAD_POSTS) {
    const evidence = [{ url: post.url, finalUrl: post.url, ok: true, status: 200, fetchedAt: "2026-12-18T12:00:00Z", sha256: "a".repeat(64), text: post.xCopy }];
    const check = checkDraft({ slug: "x", title: post.title, summary: post.xCopy, paragraphs: [post.xCopy], xCopy: post.xCopy,
      claims: [{ claim: post.xCopy, quote: post.xCopy, sourceUrl: post.url }] }, evidence, config);
    assert.ok(check.reasons.some((reason) => /Low substance|Filler/.test(reason)), post.id + " " + check.reasons.join(" "));
  }
});

test("substance floor lets recent good dispatches through", () => {
  for (const post of GOOD_POSTS) assert.equal(substanceReason(post), null, post.slug + ": " + substanceReason(post));
});

test("meta filler is blocked even without the source URL", () => {
  for (const xCopy of ["The release is available on the agency's website.", "The notice was last updated on 3 December 2026.",
    "The portal is unavailable due to maintenance.", "The report has 40 pages.", "The handbook has twelve chapters."]) {
    assert.ok(substanceReason({ title: "Notice", xCopy }), xCopy);
  }
  // A length remark next to a real figure is not filler.
  assert.equal(substanceReason({ title: "GAO report", xCopy: "GAO found $2.3 billion in improper payments. The report has 40 pages." }), null);
});

test("GOV.UK reference pages: old guidance, forms, regulations and manuals are not news; new guidance can be", () => {
  const mod = "https://www.gov.uk/government/publications/";
  assert.ok(govukReferenceReason({ url: mod + "service-leavers-pack", govukFormat: "guidance", govukFirstPublishedAt: "2012-06-01T00:00:00Z", fetchedAt: "2026-12-18T13:05:00Z" }));
  assert.ok(govukReferenceReason({ url: mod + "home-guard-service-questionnaire", govukFormat: "form", govukFirstPublishedAt: "2026-12-18T08:00:00Z", fetchedAt: "2026-12-18T08:24:00Z" }));
  assert.ok(govukReferenceReason({ url: mod + "maa-regulatory-notices-rn", govukFormat: "regulation" }));
  assert.ok(govukReferenceReason({ url: "https://www.gov.uk/guidance/war-pension-scheme-wps" }));
  assert.equal(govukReferenceReason({ url: mod + "tf-raid", govukFormat: "guidance", govukFirstPublishedAt: "2026-12-17T13:59:27Z", fetchedAt: "2026-12-17T14:21:20Z" }), null);
  assert.equal(govukReferenceReason({ url: "https://www.gov.uk/government/news/virtual-simulation-training", govukFormat: "news_story" }), null);
  assert.equal(govukReferenceReason({ url: "https://www.sec.gov/newsroom/press-releases/2026-1", govukFormat: "form" }), null);
  assert.ok(substanceReason({ url: mod + "government-financial-reporting-manual-2027-28", title: "The Government Financial Reporting Manual: 2027-28",
    summary: "The manual is published by HM Treasury.", govukFormat: "guidance", govukFirstPublishedAt: "2026-12-18T10:00:12Z", fetchedAt: "2026-12-18T10:24:46Z" }));
});

test("UK MOD and HM Treasury read the GOV.UK news and communications feed", () => {
  const sources = JSON.parse(readFileSync(new URL("../config/sources.json", import.meta.url), "utf8")).sources;
  const govuk = sources.filter((source) => /gov\.uk/.test(source.url));
  assert.deepEqual(govuk.map((source) => source.id).sort(), ["hm-treasury", "uk-mod"]);
  for (const source of govuk) assert.match(source.url, /^https:\/\/www\.gov\.uk\/search\/news-and-communications\.atom\?organisations/);
});

test("European Commission Press Corner pages are read from the Press Corner API", async (t) => {
  assert.equal(pressCornerApiUrl("https://ec.europa.eu/commission/presscorner/detail/en/ip_26_2852"),
    "https://ec.europa.eu/commission/presscorner/api/documents?reference=IP%2F26%2F2852&language=en");
  assert.match(pressCornerApiUrl("https://ec.europa.eu/commission/presscorner/detail/en/statement_26_2879"), /reference=STATEMENT%2F26%2F2879/);
  assert.equal(pressCornerApiUrl("https://ec.europa.eu/commission/presscorner/home/en"), null);
  assert.equal(pressCornerApiUrl("https://www.sec.gov/commission/presscorner/detail/en/ip_26_2852"), null);
  const body = "<p>The European Commission published today a new implementing act updating the distribution of steel tariff quotas to the EU's trading partners defined in an implementing act adopted in June 2026.</p>";
  strictFetch(t, async (url) => {
    if (url.startsWith("https://ec.europa.eu/commission/presscorner/api/documents?reference=IP%2F26%2F2852")) {
      return Response.json({ refCd: "IP/26/2852", docuLanguageResource: { title: "Commission updates EU steel tariff quota distribution", subtitle: "Commission updates EU steel tariff quota distribution", htmlContent: body } });
    }
    if (url.includes("reference=FS%2F26%2F2872")) return Response.json({ docuLanguageResource: { title: "Factsheet", htmlContent: "" } });
    if (url.includes("mex_26_2882")) return new Response("<html><body><app-root></app-root>Press corner | European Commission --&gt;</body></html>", { headers: { "content-type": "text/html" } });
    return null;
  });
  const ok = await fetchEvidence("https://ec.europa.eu/commission/presscorner/detail/en/ip_26_2852");
  assert.equal(ok.ok, true);
  assert.equal(ok.finalUrl, "https://ec.europa.eu/commission/presscorner/detail/en/ip_26_2852");
  assert.match(ok.text, /^Commission updates EU steel tariff quota distribution The European Commission published today/);
  const factsheet = await fetchEvidence("https://ec.europa.eu/commission/presscorner/detail/en/fs_26_2872");
  assert.equal(factsheet.ok, false);
  assert.match(factsheet.unavailableReason, /no readable text/);
  assert.equal(isAppShell("Press corner | European Commission -->"), true);
  assert.equal(isAppShell("The agency opened a public comment period."), false);
});

test("a GOV.UK guidance page is skipped before the model is called", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const url = "https://www.gov.uk/government/publications/service-leavers-pack";
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, seen_at) VALUES ('uk-mod', 'feed', ?, 'h1', 'Guidance: Service leavers guide', ?)").run(url, new Date().toISOString());
  let llm = 0;
  strictFetch(t, async (target) => {
    if (target === url) return new Response('<html><head><meta name="govuk:format" content="guidance"><meta name="govuk:first-published-at" content="2012-06-01T00:00:00+01:00"></head><body><p>'
      + "The service leavers guide provides information and advice for personnel leaving regular service, including pensions and resettlement support.</p></body></html>", { headers: { "content-type": "text/html" } });
    if (target === "https://api.openai.com/v1/chat/completions") { llm++; return Response.json({ choices: [{ message: { content: "{}" } }] }); }
    return null;
  });
  const report = await draftLeads({ DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k" }, Date.now());
  assert.equal(llm, 0);
  assert.equal(report.filler, 1);
  const lead = DB.sql.prepare("SELECT status, reason FROM leads").get();
  assert.equal(lead.status, "skipped");
  assert.match(lead.reason, /GOV.UK guidance page/);
});

test("the model can reject a page as not news; the lead is skipped and never drafted again", async (t) => {
  assert.match(SYSTEM_PROMPT, /"skip": true/);
  assert.equal(modelSkipReason({ skip: true, skipReason: "manual" }), "manual");
  assert.equal(modelSkipReason({ verdict: "not_news" }), "model judged the source not news");
  assert.equal(modelSkipReason({ title: "x", skip: false }), null);
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const url = "https://www.justice.gov/opa/pr/some-notice";
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, seen_at) VALUES ('doj', 'feed', ?, 'h1', 'Notice', ?)").run(url, new Date().toISOString());
  let llm = 0;
  strictFetch(t, async (target) => {
    if (target === url) return new Response("<html><body><p>The Department of Justice website lists its office locations and opening hours for visitors.</p></body></html>", { headers: { "content-type": "text/html" } });
    if (target === "https://api.openai.com/v1/chat/completions") { llm++; return Response.json({ choices: [{ message: { content: JSON.stringify({ skip: true, skipReason: "office listing, nothing happened" }) } }] }); }
    return null;
  });
  const env = { DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k", CADENCE_JSON: JSON.stringify({ minStakesScore: 0 }) };
  const report = await draftLeads(env, Date.now());
  assert.equal(report.notNews, 1);
  assert.equal(report.drafted, 0);
  const lead = DB.sql.prepare("SELECT status, reason FROM leads").get();
  assert.equal(lead.status, "skipped");
  assert.match(lead.reason, /^model: not news: office listing/);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM pipeline_items").get().n, 0);
  await draftLeads(env, Date.now());
  assert.equal(llm, 1, "a skipped lead is not retried");
});

// 12:06 Paramaribo, 18 December 2026: "Detailed Guidance: Women in Finance Charter".
test("the 12:06 Women in Finance Charter post is blocked at lead and draft stage", () => {
  const url = "https://www.gov.uk/government/publications/women-in-finance-charter";
  const title = "Detailed Guidance: Women in Finance Charter";
  const xCopy = "The UK government's Women in Finance Charter has been updated. It asks firms to set targets for gender diversity in senior management.";
  assert.ok(fillerReason({ url, title }), "lead stage");
  assert.ok(substanceReason({ url, title, xCopy }), "draft stage, verbatim");
  // Each half is blocked on its own, without the URL or the page's document type.
  assert.ok(substanceReason({ title, summary: "The Women in Finance Charter asks firms to commit to four actions." }), "Detailed Guidance title");
  assert.ok(substanceReason({ title: "Women in Finance Charter", xCopy }), "has been updated copy");
  // The same page under a plain title, with its GOV.UK document type (guidance, first published 2016).
  assert.ok(substanceReason({ url, title: "Women in Finance Charter",
    summary: "The Women in Finance Charter asks financial services firms to commit to four key industry actions to increase the number of women in senior roles.",
    paragraphs: ["The Charter puts responsibility for progress with senior leaders and makes that progress public."],
    govukFormat: "guidance", govukFirstPublishedAt: "2016-03-22T00:00:00Z", fetchedAt: "2026-12-18T14:30:00Z" }), "guidance page metadata");
  // A real update that states a figure is not blocked by the "updated" rule.
  assert.equal(substanceReason({ url: "https://www.justice.gov/opa/pr/y", title: "Forfeiture list updated",
    xCopy: "The Justice Department updated its forfeiture list and recovered $4.2 million for victims. The filing details distributions across 140 claimants." }), null);
  for (const post of GOOD_POSTS) assert.equal(substanceReason(post), null, post.slug);
});
