import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../pipeline/config.mjs";
import { settingsStore } from "../pipeline/settings.mjs";
import { originalReportOutlet, readLeadAccounts } from "../pipeline/x-leads.mjs";
import { citedOutlets, findOriginalReport, isOriginalReportUrl, reportOverlap, tipNames } from "../pipeline/original-report.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const { primaryDomains } = loadConfig({});
const ACCOUNT = { id: "1200616796295847936", username: "unusual_whales" };
const UW_TEXT = "BREAKING: Israeli PM Gadi Eisenkot\u2019s team found wiped computers and no records, binders or security briefings when they took over Netanyahu\u2019s office, per Channel 12.\n\n\"It was as if we had arrived at a place belonging to a criminal organization,\" a source said.";
const N12 = "https://www.mako.co.il/news-politics/2026_q4/Article-652111d2f0392a1033.htm";
const N12_HTML = "<html><head><meta property=\"article:published_time\" content=\"2026-12-20T11:11:00Z\"></head><body><h1>\u05d0\u05d7\u05e8\u05d9 \u05e9\u05d1\u05dc\u05e9\u05db\u05ea \u05e8\u05d4\"\u05de \u05e0\u05de\u05e6\u05d0\u05d5 \u05e7\u05dc\u05e1\u05e8\u05d9\u05dd \u05e8\u05d9\u05e7\u05d9\u05dd</h1><p>\u05e8\u05d0\u05e9 \u05d4\u05de\u05de\u05e9\u05dc\u05d4 \u05d2\u05d3\u05d9 \u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05d4\u05d5\u05e4\u05ea\u05e2 \u05db\u05e9\u05e0\u05db\u05e0\u05e1 \u05dc\u05e8\u05d0\u05e9\u05d5\u05e0\u05d4 \u05dc\u05dc\u05e9\u05db\u05ea \u05e8\u05d0\u05e9 \u05d4\u05de\u05de\u05e9\u05dc\u05d4 \u05d5\u05d2\u05d9\u05dc\u05d4 \u05e9\u05dc\u05d0 \u05e0\u05e9\u05d0\u05e8 \u05d1\u05de\u05e7\u05d5\u05dd \u05e9\u05d5\u05dd \u05ea\u05d9\u05e2\u05d5\u05d3 \u05de\u05ea\u05e7\u05d5\u05e4\u05ea \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5 - \u05dc\u05d0 \u05d4\u05d9\u05d5 \u05e7\u05dc\u05e1\u05e8\u05d9\u05dd \u05d5\u05d4\u05de\u05d7\u05e9\u05d1\u05d9\u05dd \u05e4\u05d5\u05e8\u05de\u05d8\u05d5. \u05d1\u05dc\u05e9\u05db\u05d4 \u05dc\u05d0 \u05e0\u05de\u05e6\u05d0\u05d5 \u05d3\u05d5\u05d7\u05d5\u05ea, \u05e7\u05dc\u05e1\u05e8\u05d9\u05dd \u05d0\u05d5 \u05d3\u05d9\u05d5\u05d5\u05d7\u05d9\u05dd \u05d1\u05e0\u05d5\u05e9\u05d0\u05d9\u05dd \u05de\u05d3\u05d9\u05e0\u05d9\u05d9\u05dd, \u05d1\u05d9\u05d8\u05d7\u05d5\u05e0\u05d9\u05d9\u05dd \u05d0\u05d5 \u05d0\u05d7\u05e8\u05d9\u05dd. \u05d4\u05de\u05d7\u05e9\u05d1\u05d9\u05dd \u05d1\u05dc\u05e9\u05db\u05ea \u05e8\u05d0\u05e9 \u05d4\u05de\u05de\u05e9\u05dc\u05d4 \u05e0\u05de\u05d7\u05e7\u05d5 \u05d5\u05e2\u05d1\u05e8\u05d5 \u05e4\u05e8\u05de\u05d5\u05d8. \u05d2\u05d5\u05e8\u05dd \u05d4\u05de\u05e2\u05d5\u05e8\u05d4 \u05d1\u05e4\u05e8\u05d8\u05d9 \u05d4\u05d0\u05d9\u05e8\u05d5\u05e2 \u05ea\u05d9\u05d0\u05e8 \u05d0\u05ea \u05d4\u05ea\u05d3\u05d4\u05de\u05d4.</p></body></html>";
const bingItem = (title, url, date, desc = "") => `<item><title>${title}</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=${encodeURIComponent(url)}</link><description>${desc}</description><pubDate>${date}</pubDate></item>`;
const rss = (items) => new Response(`<?xml version="1.0"?><rss version="2.0"><channel>${items.join("")}</channel></rss>`, { headers: { "content-type": "application/xml" } });
const html = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

// Routes: X timeline posts per call, registries empty, everything else from `extra`.
function network(t, timeline, extra = () => null) {
  const calls = [];
  strictFetch(t, async (url) => {
    calls.push(url);
    if (url.startsWith("https://api.x.com/2/users/")) return Response.json(timeline());
    const e = extra(url);
    if (e) return e;
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) return Response.json({ results: [] });
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) return new Response("<feed></feed>", { headers: { "content-type": "application/atom+xml" } });
    if (url.startsWith("https://www.federalregister.gov/api/v1/documents.json")) return Response.json({ results: [] });
    if (url === "https://api.usaspending.gov/api/v2/search/spending_by_award/") return Response.json({ results: [] });
    if (url.startsWith("https://efts.sec.gov/")) return Response.json({ hits: { hits: [] } });
    if (url.startsWith("https://api.congress.gov/")) return Response.json({ bills: [] });
    if (url.startsWith("https://www.bing.com/") || url.startsWith("https://news.google.com/") || url.startsWith("https://rcs.mako.co.il/")) return rss([]);
    return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
  });
  return calls;
}

function setup() {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  return { DB, settings: settingsStore({ DB }), env: { DB, X_BEARER_TOKEN: "bearer" } };
}
const pending = async (settings) => JSON.parse((await settings.get("x_pending_leads")) || "[]");

test("cited outlet detection and Hebrew name overlap", () => {
  assert.deepEqual(citedOutlets(UW_TEXT).map((o) => o.name), ["Channel 12"]);
  assert.deepEqual(citedOutlets("Channel 12 aired a cooking show").map((o) => o.name), []);
  assert.deepEqual(tipNames("Gadi Eisenkot took over Netanyahu\u2019s office"), ["Gadi Eisenkot", "Netanyahu"]);
  assert.equal(reportOverlap(["Gadi Eisenkot", "Netanyahu"], "\u05d2\u05d3\u05d9 \u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 ... \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5").ok, true);
  assert.equal(reportOverlap(["Gadi Eisenkot", "Netanyahu"], "Eisenkot meets Mossad chief").ok, false);
  assert.equal(isOriginalReportUrl(N12), true);
  assert.equal(isOriginalReportUrl("https://mako.co.il.evil.example/x"), false);
});

test("linkless X lead: active primary lookup attaches a verified record", async (t) => {
  const { settings, env } = setup();
  const frDoc = "https://www.federalregister.gov/documents/2026/12/08/2026-24887/imposition-of-special-measure-prohibiting-certain-transmittal-of-funds-involving-mexc-global";
  network(t, () => ({ data: [{ id: "201", text: "Treasury FinCEN extends MEXC Global money laundering order by 30 days, citing Russian illicit finance", created_at: "2026-12-10T12:00:00Z", entities: {} }], meta: { newest_id: "201" } }),
    (url) => {
      if (url.startsWith("https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=%22")) return Response.json({ results: [
        { document_number: "2026-24887", title: "Imposition of Special Measure Prohibiting Certain Transmittal of Funds Involving MEXC Global; Extension of Effective Date",
          html_url: frDoc, publication_date: "2026-12-08", abstract: "FinCEN extends the effective date of its order on MEXC Global, tied to Russian illicit finance." }] });
      if (url === "https://www.federalregister.gov/api/v1/documents/2026-24887.json") return Response.json({ document_number: "2026-24887",
        title: "Imposition of Special Measure Prohibiting Certain Transmittal of Funds Involving MEXC Global",
        abstract: "FinCEN is issuing notice of an order amending its November 2026 order prohibiting certain transmittals of funds involving MEXC Global, determined to be of primary money laundering concern in connection with Russian illicit finance.", body_html_url: null });
      return null;
    });
  const leads = await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-10T13:00:00Z") });
  assert.equal(leads.length, 1, JSON.stringify(leads));
  assert.equal(leads[0].url, frDoc);
  assert.equal(leads[0].summary, "");
  assert.deepEqual(await pending(settings), []);
});

test("linkless X lead: original-report fallback attaches the cited Channel 12 article, marked as a report", async (t) => {
  const { settings, env } = setup();
  network(t, () => ({ data: [{ id: "2134728914396123153", text: UW_TEXT, created_at: "2026-12-20T19:13:29Z", entities: {} }], meta: { newest_id: "2134728914396123153" } }),
    (url) => {
      if (url.startsWith("https://www.bing.com/news/search")) return rss([bingItem("\u05d0\u05d7\u05e8\u05d9 \u05e9\u05d1\u05dc\u05e9\u05db\u05ea \u05e8\u05d4\"\u05de \u05e0\u05de\u05e6\u05d0\u05d5 \u05e7\u05dc\u05e1\u05e8\u05d9\u05dd \u05e8\u05d9\u05e7\u05d9\u05dd", N12, "Sun, 20 Dec 2026 11:11:00 GMT", "\u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5")]);
      if (url === N12) return html(N12_HTML);
      return null;
    });
  const leads = await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-20T19:30:00Z") });
  assert.equal(leads.length, 1, JSON.stringify(leads));
  assert.equal(leads[0].url, N12);
  assert.equal(originalReportOutlet(leads[0].summary), "Channel 12");
  assert.equal(leads[0].via, "https://x.com/unusual_whales/status/2134728914396123153");
});

test("original-report fallback rejects a bot wall, a wrong-entity article and a stale article", async () => {
  const tip = { title: UW_TEXT, publishedAt: "2026-12-20T19:13:29Z" };
  const now = () => new Date("2026-12-20T19:30:00Z");
  const bing = (items) => async (url) => {
    if (url.startsWith("https://www.bing.com/news/search")) return rss(items);
    if (url.startsWith("https://news.google.com/") || url.startsWith("https://rcs.mako.co.il/")) return rss([]);
    return null;
  };
  const wall = bing([bingItem("\u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5", N12, "Sun, 20 Dec 2026 11:11:00 GMT")]);
  const r1 = await findOriginalReport(tip, { now, fetchImpl: async (u, i) => (u === N12 ? html("<html><title>Radware Block Page</title></html>") : (await wall(u)) || html("", 404)) });
  assert.equal(r1.ok, false);
  assert.ok(r1.attempts.some((a) => a.reason === "bot wall / challenge page"), JSON.stringify(r1.attempts));

  const other = "https://www.mako.co.il/news-politics/2026_q4/Article-other.htm";
  const wrong = bing([bingItem("\u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5", other, "Sun, 20 Dec 2026 11:11:00 GMT")]);
  const r2 = await findOriginalReport(tip, { now, fetchImpl: async (u) => (u === other ? html("<html><body>" + "Weather report for Tel Aviv with plenty of text. ".repeat(20) + "</body></html>") : (await wrong(u)) || html("", 404)) });
  assert.equal(r2.ok, false);
  assert.ok(r2.attempts.some((a) => a.reason === "named entities do not overlap"), JSON.stringify(r2.attempts));

  const stale = bing([bingItem("\u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5", N12, "Mon, 01 Dec 2026 11:11:00 GMT")]);
  let fetchedArticle = false;
  const r3 = await findOriginalReport(tip, { now, fetchImpl: async (u) => { if (u === N12) fetchedArticle = true; return (await stale(u)) || html("", 404); } });
  assert.equal(r3.ok, false);
  assert.equal(fetchedArticle, false);
});

test("fail closed: unresolved linkless X lead produces no lead and is kept for retry", async (t) => {
  const { settings, env } = setup();
  network(t, () => ({ data: [{ id: "301", text: UW_TEXT, created_at: "2026-12-20T19:13:29Z", entities: {} }], meta: { newest_id: "301" } }),
    (url) => (url === N12 ? html("<html><title>Radware Block Page</title></html>") : null));
  const leads = await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-20T19:30:00Z") });
  assert.equal(leads.length, 0);
  const q = await pending(settings);
  assert.equal(q.length, 1);
  assert.equal(q[0].id, "301");
  assert.equal(q[0].attempts, 1);
  assert.equal(await settings.get("x_since:" + ACCOUNT.id), "301");
});

test("unresolved X lead is retried after since_id advances, and attaches when the source appears", async (t) => {
  const { settings, env } = setup();
  let call = 0;
  let articleUp = false;
  network(t, () => (++call === 1
    ? { data: [{ id: "301", text: UW_TEXT, created_at: "2026-12-20T19:13:29Z", entities: {} }], meta: { newest_id: "301" } }
    : { data: [], meta: {} }),
  (url) => {
    if (url.startsWith("https://www.bing.com/news/search")) return rss([bingItem("\u05d0\u05d9\u05d6\u05e0\u05e7\u05d5\u05d8 \u05e0\u05ea\u05e0\u05d9\u05d4\u05d5", N12, "Sun, 20 Dec 2026 11:11:00 GMT")]);
    if (url === N12) return articleUp ? html(N12_HTML) : html("<html><title>Radware Block Page</title></html>");
    return null;
  });
  assert.equal((await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-20T19:30:00Z") })).length, 0);
  assert.equal((await pending(settings))[0].attempts, 1);
  articleUp = true;
  const leads = await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-20T20:00:00Z") });
  assert.equal(leads.length, 1, JSON.stringify(leads));
  assert.equal(leads[0].url, N12);
  assert.deepEqual(await pending(settings), []);
});

test("retry expires after 24 hours and after the attempt cap", async (t) => {
  const { settings, env } = setup();
  network(t, () => ({ data: [], meta: {} }));
  const base = { id: "401", title: UW_TEXT, createdAt: "2026-12-20T19:13:29Z", via: "https://x.com/unusual_whales/status/401", account: ACCOUNT };
  await settings.set("x_pending_leads", JSON.stringify([{ ...base, attempts: 1, firstSeen: "2026-12-20T19:30:00Z" }]));
  await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-21T20:00:00Z") });
  assert.deepEqual(await pending(settings), []);
  await settings.set("x_pending_leads", JSON.stringify([{ ...base, attempts: 6, firstSeen: "2026-12-21T19:30:00Z" }]));
  await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-21T20:00:00Z") });
  assert.deepEqual(await pending(settings), []);
});

test("per-run cap: posts beyond the resolve cap stay queued without spending an attempt", async (t) => {
  const { settings, env } = setup();
  network(t, () => ({ data: [1, 2, 3].map((n) => ({ id: "50" + n, text: UW_TEXT + " " + n, created_at: "2026-12-20T19:13:29Z", entities: {} })), meta: { newest_id: "503" } }));
  await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { maxResolve: 1, now: () => new Date("2026-12-20T19:30:00Z") });
  const q = await pending(settings);
  assert.equal(q.length, 3);
  assert.deepEqual(q.map((p) => p.attempts || 0).sort(), [0, 0, 1]);
});

test("guardrails: an original-report draft must attribute the outlet; unattributed copy is blocked", () => {
  const config = loadConfig({});
  const text = "Channel 12 reported that Eisenkot found wiped computers and no records in Netanyahu's office.";
  const evidence = [{ ok: true, url: N12, finalUrl: N12, text, status: 200, fetchedAt: "2026-12-20T19:30:00Z", sha256: "x" }];
  const draft = { title: "Channel 12 says Eisenkot found wiped computers", slug: "channel-12-says-eisenkot-found-wiped-computers",
    summary: "s", paragraphs: ["p"], originalReportOutlet: "Channel 12", leadKind: "x",
    xCopy: "Eisenkot found wiped computers and no records in Netanyahu's office.",
    claims: [{ claim: "c", quote: "Eisenkot found wiped computers and no records", sourceUrl: N12 }] };
  const unattributed = checkDraft(draft, evidence, config);
  assert.ok(unattributed.reasons.some((r) => /must be attributed/.test(r)), JSON.stringify(unattributed.reasons));
  assert.equal(unattributed.claims[0].originalReport, true);
  assert.equal(unattributed.claims[0].primary, false);
  const attributed = checkDraft({ ...draft, xCopy: "Channel 12 reported that Eisenkot found wiped computers and no records in Netanyahu's office." }, evidence, config);
  assert.ok(!attributed.reasons.some((r) => /primary source|attributed|No verified/.test(r)), JSON.stringify(attributed.reasons));
  const noMark = checkDraft({ ...draft, originalReportOutlet: null }, evidence, config);
  assert.ok(noMark.reasons.some((r) => /no fetched primary source/.test(r)));
});

// ---- Bot-walled outlet's own RSS item as evidence (Josh, 2026-12-28 17:37) ----
const RSS_FEED = "https://rcs.mako.co.il/rss/news-israel.xml";
const rssItem = (title, url, date, desc) => `<item><title>${title}</title><link>${url}</link><description>${desc}</description><pubDate>${date}</pubDate></item>`;
const HE_TITLE = "אחרי שבלשכת רה\"מ נמצאו קלסרים ריקים: בדמוקרטים דורשים חקירה";
const HE_DESC = "ראש הממשלה גדי איזנקוט גילה שלא נשאר בלשכה שום תיעוד מתקופת נתניהו - לא היו קלסרים והמחשבים פורמטו.";
const WALL = "<html><head><title>Radware Block Page</title></head><body>Radware</body></html>";

function reportFetch({ feedItems = [], bingItems = [], article }) {
  return async (url) => {
    if (url === RSS_FEED) return rss(feedItems);
    if (url.startsWith("https://rcs.mako.co.il/")) return rss([]);
    if (url.startsWith("https://www.bing.com/news/search")) return rss(bingItems);
    if (url.startsWith("https://news.google.com/")) return rss([]);
    if (url === N12) return article();
    return html("", 404);
  };
}
const tipUW = { title: UW_TEXT, publishedAt: "2026-12-20T19:13:29Z" };
const atTip = () => new Date("2026-12-20T19:30:00Z");

test("RSS evidence: bot-walled first-party RSS article with matching entities and date attaches", async () => {
  const r = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
    feedItems: [rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)], article: () => html(WALL) }) });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.equal(r.url, N12);
  assert.equal(r.source_kind, "original_report");
  assert.equal(r.evidence_kind, "rss_item");
  assert.match(r.excerpt, /איזנקוט/);
});

test("RSS evidence: entity mismatch, thin text, missing or out-of-window date fail closed", async () => {
  const cases = [
    rssItem("מזג האוויר בתל אביב", N12, "Sun, 20 Dec 2026 11:11:00 GMT", "תחזית מזג האוויר להיום ומחר ברחבי הארץ, טמפרטורות נוחות ורוחות קלות לאורך החוף"),
    rssItem("איזנקוט נתניהו", N12, "Sun, 20 Dec 2026 11:11:00 GMT", ""),
    rssItem(HE_TITLE, N12, "", HE_DESC),
    rssItem(HE_TITLE, N12, "Tue, 01 Dec 2026 11:11:00 GMT", HE_DESC),
  ];
  for (const item of cases) {
    const r = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({ feedItems: [item], article: () => html(WALL) }) });
    assert.equal(r.ok, false, JSON.stringify(r));
  }
});

test("RSS evidence: 404/410 article from first-party RSS fails closed; 403 bot wall uses RSS item", async () => {
  for (const status of [404, 410]) {
    const r = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
      feedItems: [rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)], article: () => html("gone", status) }) });
    assert.equal(r.ok, false, status + " " + JSON.stringify(r));
  }
  const r403 = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
    feedItems: [rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)], article: () => html("forbidden", 403) }) });
  assert.equal(r403.ok, true, JSON.stringify(r403.attempts));
  assert.equal(r403.evidence_kind, "rss_item");
});

test("RSS evidence: bot-walled article found only via Bing fails closed", async () => {
  const r = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
    bingItems: [bingItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)], article: () => html(WALL) }) });
  assert.equal(r.ok, false, JSON.stringify(r));
});

test("RSS evidence: readable 200 article still verifies the full article body", async () => {
  const r = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
    feedItems: [rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)], article: () => html(N12_HTML) }) });
  assert.equal(r.ok, true, JSON.stringify(r.attempts));
  assert.equal(r.evidence_kind, undefined);
  const mismatch = await findOriginalReport(tipUW, { now: atTip, fetchImpl: reportFetch({
    feedItems: [rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)],
    article: () => html("<html><body>" + "Weather report for Tel Aviv with plenty of text. ".repeat(20) + "</body></html>") }) });
  assert.equal(mismatch.ok, false);
});

test("RSS evidence: X lead stores the RSS item text, and drafting uses it when the article is bot-walled", async (t) => {
  const { settings, env } = setup();
  network(t, () => ({ data: [{ id: "601", text: UW_TEXT, created_at: "2026-12-20T19:13:29Z", entities: {} }], meta: { newest_id: "601" } }),
    (url) => {
      if (url === RSS_FEED) return rss([rssItem(HE_TITLE, N12, "Sun, 20 Dec 2026 11:11:00 GMT", HE_DESC)]);
      if (url === N12) return html(WALL);
      return null;
    });
  const leads = await readLeadAccounts(env, [ACCOUNT], primaryDomains, settings, { now: () => new Date("2026-12-20T19:30:00Z") });
  assert.equal(leads.length, 1, JSON.stringify(leads));
  assert.equal(originalReportOutlet(leads[0].summary), "Channel 12");
  const { rssEvidenceText } = await import("../pipeline/x-leads.mjs");
  assert.match(rssEvidenceText(leads[0].summary), /נתניהו/);
});
