import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../pipeline/config.mjs";
import {
  activePrimaryLookup, createActiveLookupBudget, dateInWindow, dateWindow, overlapCheck, queryTerm, routeActiveLookup, tipTerms,
} from "../pipeline/active-lookup.mjs";
import { extractLeadSignals, matchWireTipToPrimaryRecord } from "../pipeline/lead-resolver.mjs";
import { SYSTEM_PROMPT } from "../pipeline/draft.mjs";
import { strictFetch } from "./helpers.mjs";

const NOW = () => new Date("2026-12-20T15:00:00Z");
const { primaryDomains } = loadConfig({});
const FR_DOC = "https://www.federalregister.gov/documents/2026/12/08/2026-24887/imposition-of-special-measure-prohibiting-certain-transmittal-of-funds-involving-mexc-global";
const MEXC_TIP = { title: "Treasury FinCEN extends MEXC Global money laundering order by 30 days, citing Russian illicit finance",
  summary: "", url: "https://www.reuters.com/tip/mexc", outlet: "Reuters", publishedAt: "2026-12-10T12:00:00Z" };

// Existing registry endpoints answer "nothing", so only the active lookup can attach a record.
function registryMiss(url) {
  if (url.startsWith("https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=") && !url.includes("publication_date")) return Response.json({ results: [] });
  if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) return Response.json({ results: [] });
  if (url.startsWith("https://www.courtlistener.com/feed/search/")) return new Response("<feed></feed>", { headers: { "content-type": "application/atom+xml" } });
  if (url === "https://api.usaspending.gov/api/v2/search/spending_by_award/") return Response.json({ results: [] });
  return null;
}

function mockFetch(routes, calls = []) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push(url);
    for (const [match, reply] of routes) if (typeof match === "string" ? url.startsWith(match) : match.test(url)) return typeof reply === "function" ? reply(url, init) : reply.clone();
    const miss = registryMiss(url);
    if (miss) return miss;
    return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
  };
}

const frSearch = (rows) => ["https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=%22", () => Response.json({ results: rows })];
const frDoc = (text) => ["https://www.federalregister.gov/api/v1/documents/2026-24887.json", () => Response.json({ title: "Imposition of Special Measure", document_number: "2026-24887",
  abstract: text, body_html_url: null })];

test("routing picks APIs by topic and query terms prefer the subject over agency names", () => {
  const s = extractLeadSignals(MEXC_TIP.title);
  assert.ok(routeActiveLookup(MEXC_TIP.title, s).includes("federal_register"));
  assert.equal(queryTerm(tipTerms(s, MEXC_TIP.title)), "MEXC Global");
  assert.ok(routeActiveLookup("Judge unseals filing in Acme lawsuit", extractLeadSignals("Judge unseals filing in Acme lawsuit")).includes("courtlistener"));
  assert.ok(routeActiveLookup("Pentagon awards $2 billion contract to Acme", {}).includes("usaspending"));
  assert.ok(routeActiveLookup("Senate passes whistleblower bill", {}).includes("congress"));
  assert.ok(routeActiveLookup("SEC charges Acme", {}).includes("sec_edgar"));
  assert.ok(routeActiveLookup("anything", {}, 3).length <= 3);
  const w = dateWindow("2026-12-10T12:00:00Z", NOW().getTime());
  assert.equal(dateInWindow("2026-12-08", w), true);
  assert.equal(dateInWindow("2026-06-01", w), false);
  const terms = tipTerms(extractLeadSignals("Justice Department watchdog flags whistleblower reprisal gaps"), "Justice Department watchdog flags whistleblower reprisal gaps");
  assert.equal(overlapCheck({}, terms, "Justice Department announces new fraud rewards program").ok, false, "agency name alone is not overlap");
  assert.equal(overlapCheck({}, terms, "Justice Department watchdog flags whistleblower reprisal gaps for contractors").ok, true);
});

test("active lookup finds and attaches a verified Federal Register record when the tip has no link and registries miss", async (t) => {
  const calls = [];
  const fetchImpl = mockFetch([
    frSearch([{ title: "Imposition of Special Measure Prohibiting Certain Transmittal of Funds Involving MEXC Global", html_url: FR_DOC,
      publication_date: "2026-12-08", abstract: "FinCEN order involving MEXC Global, a primary money laundering concern tied to Russian illicit finance." }]),
    frDoc("FinCEN is issuing notice of an order prohibiting certain transmittals of funds involving MEXC Global, determined to be of primary money laundering concern in connection with Russian illicit finance."),
  ], calls);
  strictFetch(t, fetchImpl);
  const m = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl });
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(m.url, FR_DOC);
  assert.equal(m.provenance.method, "active_api_search");
  assert.equal(m.provenance.api, "federal_register");
  assert.equal(m.provenance.wireTipUrl, MEXC_TIP.url);
  assert.ok(m.provenance.matched.includes("MEXC Global"));
  assert.ok(calls.some((u) => u.includes("publication_date")), "active Federal Register search ran");
});

test("active lookup attaches verified DOJ, USASpending and SEC EDGAR records", async (t) => {
  const dojUrl = "https://www.justice.gov/opa/pr/acme-logistics-sentenced";
  const usaId = "CONT_AWD_123_9700";
  const routes = [
    ["https://www.justice.gov/api/v1/press_releases.json?pagesize=10", () => Response.json({ results: [
      { title: "Acme Logistics Sentenced for Sanctions Evasion", url: dojUrl, date: Math.floor(Date.parse("2026-12-15") / 1000), teaser: "" }] })],
    [dojUrl, () => new Response("<html><body><p>Acme Logistics was sentenced and ordered to pay a $45 million fine for conspiring to violate sanctions by shipping electronics.</p></body></html>", { headers: { "content-type": "text/html" } })],
    ["https://api.usaspending.gov/api/v2/search/spending_by_award/", (url, init) => {
      const body = JSON.parse(init.body || "{}");
      if (!body.filters?.time_period) return Response.json({ results: [] });
      return Response.json({ results: [{ generated_internal_id: usaId, "Recipient Name": "Northrop Beacon Systems", "Awarding Agency": "Department of Defense",
        Description: "Northrop Beacon Systems radar sustainment", "Start Date": "2026-12-12" }] });
    }],
    ["https://api.usaspending.gov/api/v2/awards/" + usaId, () => Response.json({ piid: "123", recipient: { recipient_name: "Northrop Beacon Systems" },
      total_obligation: 22000000, description: "Northrop Beacon Systems radar sustainment sole source contract awarded by the Department of Defense" })],
    ["https://efts.sec.gov/LATEST/search-index", (url) => !url.includes("dateRange=custom") ? Response.json({ hits: { hits: [] } }) : Response.json({ hits: { hits: [{ _id: "0000000000-26-000001:acme.htm",
      _source: { ciks: ["0001234567"], display_names: ["Zephyr Robotics Inc  (CIK 0001234567)"], form: "8-K", file_date: "2026-12-14" } }] } })],
    ["https://www.sec.gov/Archives/edgar/data/1234567/000000000026000001/acme.htm", () => new Response("<html><body><p>Zephyr Robotics Inc reported that the SEC opened an investigation into its revenue recognition practices in December.</p></body></html>", { headers: { "content-type": "text/html" } })],
  ];
  const fetchImpl = mockFetch(routes);
  strictFetch(t, fetchImpl);

  const doj = await matchWireTipToPrimaryRecord({ title: "DOJ: Acme Logistics sentenced over sanctions evasion scheme", url: "https://ap.example/x", outlet: "AP", publishedAt: "2026-12-16T00:00:00Z" },
    primaryDomains, {}, NOW, { fetchImpl, minStakesScore: 0 });
  assert.equal(doj.ok, true, JSON.stringify(doj));
  assert.equal(doj.url, dojUrl);
  assert.equal(doj.provenance?.api, "doj");

  const usa = await matchWireTipToPrimaryRecord({ title: "Pentagon awards Northrop Beacon Systems $22 million sole-source contract for radar sustainment", url: "https://ap.example/y", outlet: "AP", publishedAt: "2026-12-16T00:00:00Z" },
    primaryDomains, {}, NOW, { fetchImpl });
  assert.equal(usa.ok, true, JSON.stringify(usa));
  assert.equal(usa.url, "https://www.usaspending.gov/award/" + usaId);
  assert.equal(usa.provenance?.api, "usaspending");

  const sec = await matchWireTipToPrimaryRecord({ title: "SEC opens investigation into Zephyr Robotics revenue accounting, investors say", url: "https://ap.example/z", outlet: "AP", publishedAt: "2026-12-16T00:00:00Z" },
    primaryDomains, {}, NOW, { fetchImpl, minStakesScore: 0 });
  assert.equal(sec.ok, true, JSON.stringify(sec));
  assert.equal(sec.provenance?.api, "sec_edgar");
});

test("mismatch rejection: wrong entity or stale date fails closed as unresolved_wire_tip", async (t) => {
  const wrongEntity = mockFetch([
    frSearch([{ title: "Notice of OFAC Sanctions Action", html_url: FR_DOC, publication_date: "2026-12-08", abstract: "MEXC Global" }]),
    frDoc("OFAC designated several persons connected to a narcotics trafficking network operating in a different region entirely."),
  ]);
  strictFetch(t, wrongEntity);
  const a = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl: wrongEntity });
  assert.equal(a.ok, false);
  assert.equal(a.code, "unresolved_wire_tip");

  const stale = mockFetch([
    frSearch([{ title: "MEXC Global special measure", html_url: FR_DOC, publication_date: "2026-03-01", abstract: "MEXC Global" }]),
    frDoc("FinCEN order involving MEXC Global money laundering."),
  ]);
  const b = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl: stale });
  assert.equal(b.ok, false);
  assert.equal(b.code, "unresolved_wire_tip");
});

test("non-200 and PDF-only candidate documents are rejected and fail closed", async (t) => {
  const blocked = mockFetch([
    frSearch([{ title: "MEXC Global special measure", html_url: FR_DOC, publication_date: "2026-12-08", abstract: "MEXC Global" }]),
    ["https://www.federalregister.gov/api/v1/documents/2026-24887.json", () => new Response("blocked", { status: 403 })],
  ]);
  strictFetch(t, blocked);
  const a = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl: blocked });
  assert.equal(a.ok, false);
  assert.equal(a.code, "unresolved_wire_tip");

  const pdfUrl = "https://www.federalregister.gov/documents/2026/12/08/2026-24887/mexc.pdf";
  const pdf = mockFetch([frSearch([{ title: "MEXC Global special measure", html_url: pdfUrl, publication_date: "2026-12-08", abstract: "MEXC Global" }])]);
  const b = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl: pdf });
  assert.equal(b.ok, false);
  assert.equal(b.code, "unresolved_wire_tip");
});

test("timeouts, API errors and query/run budgets fail closed without throwing", async (t) => {
  let searches = 0;
  const failing = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    const miss = registryMiss(url);
    if (miss) return miss;
    searches++;
    const err = new Error("timed out"); err.name = "TimeoutError"; throw err;
  };
  strictFetch(t, failing);
  const a = await matchWireTipToPrimaryRecord(MEXC_TIP, primaryDomains, {}, NOW, { fetchImpl: failing });
  assert.equal(a.ok, false);
  assert.equal(a.code, "unresolved_wire_tip");
  assert.ok(searches <= 3, "at most 3 active API queries per tip, got " + searches);

  const budget = createActiveLookupBudget(1);
  const signals = extractLeadSignals(MEXC_TIP.title);
  const first = await activePrimaryLookup(MEXC_TIP, signals, primaryDomains, {}, NOW, { fetchImpl: failing, budget });
  assert.equal(first.searched, true);
  const second = await activePrimaryLookup(MEXC_TIP, signals, primaryDomains, {}, NOW, { fetchImpl: failing, budget });
  assert.equal(second.ok, false);
  assert.equal(second.searched, false);
  assert.match(second.reason, /budget exhausted/);
});

test("low-stakes wire tips never trigger the active lookup", async (t) => {
  const calls = [];
  const fetchImpl = mockFetch([], calls);
  strictFetch(t, fetchImpl);
  const m = await matchWireTipToPrimaryRecord({ title: "Local town holds annual winter parade", url: "https://ap.example/p" }, primaryDomains, {}, NOW, { fetchImpl });
  assert.equal(m.ok, false);
  assert.equal(calls.length, 0);
});

test("drafting prompt carries the Pulitzer / investigative desk-edit standard", () => {
  assert.match(SYSTEM_PROMPT, /DESK EDIT, Pulitzer/);
  assert.match(SYSTEM_PROMPT, /Strictly factual/);
  assert.match(SYSTEM_PROMPT, /without taking a single competing bid/);
  assert.match(SYSTEM_PROMPT, /Medicare paid doctors \$94 billion while letting/);
});
