import assert from "node:assert/strict";
import test from "node:test";
import { isPrimaryUrl, loadConfig } from "../pipeline/config.mjs";
import { SYSTEM_PROMPT } from "../pipeline/draft.mjs";
import { DEFAULT_STAKES_THRESHOLD, isBuriedRecordSource, scoreStakes, stakesReason } from "../pipeline/editorial.mjs";
import { federalRegisterApiUrl, fetchEvidence, usaspendingApiUrl } from "../pipeline/evidence.mjs";
import { fetchFeed, parseUsaspendingAwards } from "../pipeline/feeds.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { extractPrimaryUrls, matchWireTipToPrimaryRecord } from "../pipeline/lead-resolver.mjs";
import { documentExistenceReason } from "../pipeline/quality.mjs";
import { resolveNewsroomLeads } from "../pipeline/claims.mjs";
import { autoAdvance, draftLeads, monitor } from "../pipeline/run.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const NOW = Date.parse("2026-12-20T15:00:00Z");

test("14 new buried public-record mines are configured under primaryDomains and all 7 wire-tip feeds carry role=wire_tip", () => {
  const { sources, claimFeeds, primaryDomains, cadence } = loadConfig({});
  assert.equal(cadence.minStakesScore, 4);
  const byId = new Map(sources.map((s) => [s.id, s]));
  const expectedNewMines = [
    "doj-oig",
    "courtlistener-dcd-foia",
    "courtlistener-dcd-unsealed",
    "courtlistener-nysd-unsealed",
    "courtlistener-vaed-dockets",
    "courtlistener-cand-dockets",
    "ofac-sanctions",
    "bis-export-controls",
    "usaspending-sole-source",
    "cftc-enforcement",
    "fed-enforcement",
    "fincen-actions",
    "occ-bulletins",
    "federal-register-significant-rules",
  ];
  for (const id of expectedNewMines) {
    const src = byId.get(id);
    assert.ok(src, `missing buried-record mine ${id}`);
    assert.equal(src.kind, "feed");
    assert.equal(src.tier, "buried_record", `${id} must have tier=buried_record`);
    assert.ok(isPrimaryUrl(src.url, primaryDomains), `${id} url not under primaryDomains`);
    assert.equal(isBuriedRecordSource(src), true);
  }
  assert.equal(claimFeeds.length, 7);
  for (const feed of claimFeeds) {
    assert.equal(feed.role, "wire_tip", `${feed.id} must be tagged role=wire_tip`);
  }
});

test("USASpending sole-source JSON feed parser & fetchFeed produce structured primary leads", async (t) => {
  const samplePayload = {
    results: [
      {
        "Award ID": "70Z03827FJ0000034",
        "Recipient Name": "SIKORSKY AIRCRAFT CORPORATION",
        "Award Amount": 13265200.14,
        "Awarding Agency": "Department of Homeland Security",
        Description: "OVERHAUL OF VARIOUS GEARBOXES TO BE UTILIZED ON USCG MH-60T HELICOPTERS.",
        "Start Date": "2026-12-18",
        generated_internal_id: "CONT_AWD_70Z03827FJ0000034_7008_70Z03827DJ0000002_7008",
      },
    ],
  };
  const parsed = parseUsaspendingAwards(samplePayload, 10);
  assert.equal(parsed.length, 1);
  assert.match(parsed[0].title, /Department of Homeland Security awards \$13\.3M sole-source contract to SIKORSKY AIRCRAFT CORPORATION/);
  assert.equal(parsed[0].url, "https://www.usaspending.gov/award/CONT_AWD_70Z03827FJ0000034_7008_70Z03827DJ0000002_7008");
  assert.match(parsed[0].summary, /sole-source/i);

  let method = "";
  strictFetch(t, async (url, init = {}) => {
    if (url === "https://api.usaspending.gov/api/v2/search/spending_by_award/") {
      method = init.method;
      const body = JSON.parse(init.body);
      assert.deepEqual(body.filters.extent_competed_type_codes, ["C", "G"]);
      return Response.json(samplePayload);
    }
  });
  const items = await fetchFeed({
    id: "usaspending-sole-source",
    kind: "feed",
    format: "usaspending-sole-source",
    url: "https://api.usaspending.gov/api/v2/search/spending_by_award/",
    maxItems: 5,
  }, () => new Date(NOW));
  assert.equal(method, "POST");
  assert.equal(items.length, 1);
  assert.ok(isPrimaryUrl(items[0].url, loadConfig({}).primaryDomains));
});

test("evidence adapters: Federal Register JSON API and USASpending Award API preserve public URLs as finalUrl", async (t) => {
  const frPublic = "https://www.federalregister.gov/documents/2026/12/21/2026-25859/notice-of-ofac-sanctions-action";
  assert.equal(federalRegisterApiUrl(frPublic), "https://www.federalregister.gov/api/v1/documents/2026-25859.json");
  assert.equal(federalRegisterApiUrl("https://www.federalregister.gov/documents/example"), null);

  const usaPublic = "https://www.usaspending.gov/award/CONT_AWD_70Z03827FJ0000034_7008_70Z03827DJ0000002_7008";
  assert.equal(usaspendingApiUrl(usaPublic), "https://api.usaspending.gov/api/v2/awards/CONT_AWD_70Z03827FJ0000034_7008_70Z03827DJ0000002_7008/");

  strictFetch(t, async (url) => {
    if (url === "https://www.federalregister.gov/api/v1/documents/2026-25859.json") {
      return Response.json({
        title: "Notice of OFAC Sanctions Action",
        document_number: "2026-25859",
        type: "Notice",
        agencies: [{ name: "Office of Foreign Assets Control" }],
        action: "Notice.",
        publication_date: "2026-12-21",
        abstract: "OFAC placed designated entities on the Specially Designated Nationals list.",
        body_html_url: "https://www.federalregister.gov/documents/full_text/html/2026/12/21/2026-25859.html",
      });
    }
    if (url === "https://www.federalregister.gov/documents/full_text/html/2026/12/21/2026-25859.html") {
      return new Response("<html><body><p>OFAC designated two shell companies tied to sanctions evasion.</p></body></html>", { headers: { "content-type": "text/html" } });
    }
    if (url === "https://api.usaspending.gov/api/v2/awards/CONT_AWD_70Z03827FJ0000034_7008_70Z03827DJ0000002_7008/") {
      return Response.json({
        piid: "70Z03827FJ0000034",
        recipient: { recipient_name: "SIKORSKY AIRCRAFT CORPORATION" },
        total_obligation: 13265200.14,
        awarding_agency: { toptier_agency: { name: "Department of Homeland Security" }, subtier_agency: { name: "U.S. Coast Guard" } },
        latest_transaction_contract_data: { extent_competed_description: "NOT COMPETED" },
        description: "OVERHAUL OF VARIOUS GEARBOXES TO BE UTILIZED ON USCG MH-60T HELICOPTERS.",
      });
    }
  });

  const frEv = await fetchEvidence(frPublic, () => new Date(NOW));
  assert.equal(frEv.ok, true);
  assert.equal(frEv.finalUrl, frPublic);
  assert.match(frEv.text, /Office of Foreign Assets Control/);
  assert.match(frEv.text, /sanctions evasion/);

  const usaEv = await fetchEvidence(usaPublic, () => new Date(NOW));
  assert.equal(usaEv.ok, true);
  assert.equal(usaEv.finalUrl, usaPublic);
  assert.match(usaEv.text, /SIKORSKY AIRCRAFT CORPORATION/);
  assert.match(usaEv.text, /\$13,265,200\.14/);
  assert.match(usaEv.text, /NOT COMPETED/);
});

test("scoreStakes passes high-stakes buried records and drops routine/low-stakes filings", () => {
  assert.equal(DEFAULT_STAKES_THRESHOLD, 4);

  const highStakes = [
    {
      sourceId: "doj-oig",
      url: "https://oig.justice.gov/reports/whistleblower-reprisal-gaps",
      title: "Notification of Gaps Regarding Whistleblower Reprisal Protections for Employees of FBI Contractors",
      summary: "DOJ Inspector General identified statutory gaps leaving FBI contractor employees without whistleblower reprisal protections.",
    },
    {
      sourceId: "cftc-enforcement",
      url: "https://www.cftc.gov/PressRoom/PressReleases/9329-26",
      title: "CFTC Grants over $11M in Whistleblower Awards",
      summary: "The Commodity Futures Trading Commission awarded more than $11 million to whistleblowers in an enforcement action.",
    },
    {
      sourceId: "usaspending-sole-source",
      url: "https://www.usaspending.gov/award/CONT_AWD_70Z03827FJ0000034",
      title: "Department of Homeland Security awards $13.3M sole-source contract to SIKORSKY AIRCRAFT CORPORATION",
      summary: "Award not competed for overhaul of USCG MH-60T helicopter gearboxes.",
    },
    {
      sourceId: "fincen-actions",
      url: "https://www.federalregister.gov/documents/2026/12/08/2026-24887/imposition-of-special-measure",
      title: "Imposition of Special Measure Prohibiting the Transmittal of Funds Involving CIBanco",
      summary: "FinCEN issued a final rule prohibiting US financial institutions from transmitting funds tied to money laundering concerns.",
    },
  ];
  for (const item of highStakes) {
    const res = scoreStakes(item);
    assert.equal(res.pass, true, `expected pass for ${item.sourceId}: ${res.reason}`);
    assert.ok(res.score >= 6, `expected strong score for ${item.sourceId}, got ${res.score}`);
    assert.equal(stakesReason(item), null);
  }

  const lowStakes = [
    {
      sourceId: "federal-register-rules",
      url: "https://www.federalregister.gov/documents/2026/12/20/2026-99999/sunshine-act-meeting",
      title: "Sunshine Act Meeting Notice",
      summary: "Notice of public meeting and schedule of upcoming meetings for the advisory committee.",
    },
    {
      sourceId: "sec-statements",
      url: "https://www.sec.gov/news/speech/commissioner-remarks",
      title: "Remarks by Commissioner at Annual Conference",
      summary: "Speech by the Commissioner discussing market structure history.",
    },
    {
      sourceId: "federal-register-rules",
      url: "https://www.federalregister.gov/documents/2026/12/20/2026-99998/pra",
      title: "Agency Information Collection Activities; Comment Period Extended",
      summary: "Extension of comment period under the Paperwork Reduction Act for routine forms.",
    },
    {
      sourceId: "fed-press",
      url: "https://www.federalreserve.gov/newsevents/pressreleases/other20261220a.htm",
      title: "Board announces annual regional office anniversary",
      summary: "The regional office marks its 50th year of operations.",
    },
  ];
  for (const item of lowStakes) {
    const res = scoreStakes(item);
    assert.equal(res.pass, false, `expected drop for ${item.title}: ${res.reason}`);
    assert.equal(stakesReason(item)?.code, "low_stakes");
  }
});

test("buried-finding extractor: documentExistenceReason rejects empty meta-captions and passes concrete buried findings", () => {
  assert.match(SYSTEM_PROMPT, /BURIED FINDING/i);
  assert.match(SYSTEM_PROMPT, /WikiLeaks, but not leaks/i);

  const badCaptions = [
    "The Government Accountability Office released a report on federal procurement practices. The study examines ongoing agency processes.",
    "The Inspector General published an audit examining Justice Department contractor programs. The review looks at internal procedures.",
    "A new court filing in federal court shows that the matter is under review.",
  ];
  for (const copy of badCaptions) {
    assert.ok(documentExistenceReason(copy), `expected rejection for: ${copy}`);
  }

  const goodCaptions = [
    "Justice Department auditors found FBI contractor employees lack statutory whistleblower reprisal protections, leaving retaliation complaints outside federal review.",
    "Homeland Security awarded Sikorsky Aircraft a $13.3 million sole-source contract without competition to overhaul Coast Guard helicopter gearboxes.",
    "The US derivatives regulator (CFTC) awarded over $11 million to whistleblowers whose tips led to a major enforcement recovery.",
  ];
  for (const copy of goodCaptions) {
    assert.equal(documentExistenceReason(copy), null, `expected pass for: ${copy}`);
  }

  // checkDraft blocks empty document-existence copy
  const config = loadConfig({});
  const url = "https://www.gao.gov/products/gao-27-108512";
  const evidence = [{
    url, finalUrl: url, ok: true, status: 200, fetchedAt: new Date(NOW).toISOString(), sha256: "a".repeat(64),
    text: "GAO released a report on federal procurement practices and agency oversight procedures across departments.",
  }];
  const check = checkDraft({
    slug: "gao-procurement-report",
    title: "GAO releases federal procurement report",
    summary: "GAO released a report on federal procurement practices.",
    paragraphs: ["GAO released a report on federal procurement practices across departments."],
    xCopy: "The Government Accountability Office released a report on federal procurement practices. The review examines agency oversight procedures.",
    claims: [{ claim: "GAO released a report.", quote: "GAO released a report on federal procurement practices", sourceUrl: url }],
    limits: "Report summarizes agency procedures.",
  }, evidence, config);
  assert.equal(check.ok, false);
  assert.ok(check.reasons.some((r) => /Document-existence X copy/.test(r)));
});

test("fail-closed wire-tip primary-document matcher resolves verified primary docs and ALWAYS drops unresolved/low-stakes tips", async (t) => {
  const { primaryDomains } = loadConfig({});
  assert.deepEqual(
    extractPrimaryUrls("See DOJ filing at https://www.justice.gov/opa/pr/case-1. and https://example.com/blog", primaryDomains),
    ["https://www.justice.gov/opa/pr/case-1"],
  );

  let registryQueries = 0;
  strictFetch(t, async (url) => {
    if (url === "https://www.justice.gov/opa/pr/acme-sanctions-settlement") {
      return new Response("<html><body><p>The Department of Justice fined Acme Logistics $45 million for violating OFAC sanctions and shipping dual-use electronics without export licenses.</p></body></html>", { headers: { "content-type": "text/html" } });
    }
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) {
      registryQueries++;
      if (url.includes("Apex")) {
        return Response.json({
          results: [{
            title: "Apex Defense Contractor Charged with $22 Million Procurement Fraud",
            url: "https://www.justice.gov/opa/pr/apex-defense-fraud",
            body: "Federal prosecutors charged Apex Defense Contractor with $22 million in sole-source military procurement fraud.",
          }],
        });
      }
      return Response.json({ results: [] });
    }
    if (url === "https://www.justice.gov/opa/pr/apex-defense-fraud") {
      return new Response("<html><body><p>Federal prosecutors charged Apex Defense Contractor with $22 million in sole-source military procurement fraud.</p></body></html>", { headers: { "content-type": "text/html" } });
    }
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) {
      registryQueries++;
      return new Response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>", { headers: { "content-type": "application/atom+xml" } });
    }
  });

  // 1. Direct primary-link match inside wire tip
  const direct = await matchWireTipToPrimaryRecord({
    outlet: "Reuters",
    url: "https://www.reuters.com/world/us/acme-sanctions-fine",
    title: "DOJ fines Acme Logistics $45 million for OFAC sanctions violations",
    summary: "Filing posted at https://www.justice.gov/opa/pr/acme-sanctions-settlement",
  }, primaryDomains, {}, () => new Date(NOW));
  assert.equal(direct.ok, true);
  assert.equal(direct.url, "https://www.justice.gov/opa/pr/acme-sanctions-settlement");
  assert.equal(direct.registry, "direct_primary_link");
  assert.match(direct.excerpt, /\$45 million/);

  // 2. Registry match for linkless high-stakes wire tip
  const viaRegistry = await matchWireTipToPrimaryRecord({
    outlet: "BBC",
    url: "https://www.bbc.com/news/world-us-canada-12345",
    title: "DOJ charges Apex Defense Contractor in $22 million procurement fraud",
    summary: "Prosecutors unsealed charges against Apex Defense Contractor.",
  }, primaryDomains, {}, () => new Date(NOW));
  assert.equal(viaRegistry.ok, true);
  assert.equal(viaRegistry.url, "https://www.justice.gov/opa/pr/apex-defense-fraud");
  assert.equal(viaRegistry.registry, "doj");

  // 3. Unresolved wire tip ALWAYS fails closed (never returns wire URL)
  const unresolved = await matchWireTipToPrimaryRecord({
    outlet: "Guardian",
    url: "https://www.theguardian.com/us-news/2026/dec/20/mystery-probe",
    title: "DOJ indicts Phantom Syndicate in $50 million sanctions evasion scheme",
    summary: "No primary record exists yet.",
  }, primaryDomains, {}, () => new Date(NOW));
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.code, "unresolved_wire_tip");
  assert.equal(unresolved.url, null);

  // 4. Low-stakes wire tip is dropped BEFORE touching any registry
  const beforeLowStakes = registryQueries;
  const lowStakesTip = await matchWireTipToPrimaryRecord({
    outlet: "NYT",
    url: "https://www.nytimes.com/2026/12/20/arts/museum-gala.html",
    title: "Annual regional museum gala celebrates local architecture",
    summary: "Hundreds attended the evening reception.",
  }, primaryDomains, {}, () => new Date(NOW));
  assert.equal(lowStakesTip.ok, false);
  assert.equal(lowStakesTip.code, "low_stakes");
  assert.equal(registryQueries, beforeLowStakes, "low-stakes tip must not query any registry");
});

test("wire-only item can NEVER bypass monitor, draftLeads, checkDraft, or autoAdvance without a primary URL", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url) => {
    if (url === "https://www.nytimes.com/2026/12/20/wire-only-story") {
      return new Response("<html><body><p>DOJ fined Example Bank $100 million for sanctions violations.</p></body></html>", { headers: { "content-type": "text/html" } });
    }
    if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 });
  });

  // 1. monitor skips sources tagged role: "wire_tip"
  const monReport = await monitor({
    DB,
    SOURCES_JSON: JSON.stringify([{ id: "nyt-wire", kind: "feed", role: "wire_tip", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml" }]),
    LEAD_ACCOUNTS_JSON: "[]",
  }, NOW);
  assert.equal(monReport.feeds, 0);
  assert.equal(monReport.newLeads, 0);

  // 2. draftLeads skips a wire_tip lead whose URL is not a primary domain
  const stamp = new Date(NOW - 60_000).toISOString();
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, seen_at) VALUES ('news:nyt', 'feed', ?, 'w1', ?, ?)")
    .run("https://www.nytimes.com/2026/12/20/wire-only-story", "DOJ fined Example Bank $100 million for sanctions violations", stamp);
  const draftRep = await draftLeads({ DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k" }, NOW);
  assert.equal(draftRep.drafted, 0);
  assert.equal(draftRep.unresolvedWireTips, 1);

  // 3. checkDraft blocks any wire_tip draft with no primary claim
  const check = checkDraft({
    slug: "wire-only-story",
    leadKind: "wire_tip",
    title: "DOJ fined Example Bank $100 million",
    summary: "DOJ fined Example Bank $100 million.",
    paragraphs: ["DOJ fined Example Bank $100 million for sanctions violations."],
    xCopy: "Federal prosecutors fined Example Bank $100 million for sanctions violations. Regulators barred two executives from banking.",
    claims: [{ claim: "DOJ fined Example Bank.", quote: "fined Example Bank $100 million", sourceUrl: "https://www.nytimes.com/2026/12/20/wire-only-story" }],
    limits: "Wire report only.",
  }, [{
    url: "https://www.nytimes.com/2026/12/20/wire-only-story",
    finalUrl: "https://www.nytimes.com/2026/12/20/wire-only-story",
    ok: true, status: 200, fetchedAt: stamp, sha256: "b".repeat(64),
    text: "DOJ fined Example Bank $100 million for sanctions violations.",
  }], loadConfig({}));
  assert.equal(check.ok, false);
  assert.ok(check.reasons.some((r) => /Unresolved wire tip/.test(r)));

  // 4. autoAdvance blocks a drafted wire_tip item with no primary claim
  const article = {
    slug: "wire-only-draft",
    title: "DOJ fined Example Bank $100 million",
    summary: "DOJ fined Example Bank $100 million.",
    paragraphs: ["DOJ fined Example Bank $100 million for sanctions violations."],
    sources: [],
    claims: [{ claim: "DOJ fined Example Bank.", quote: "fined Example Bank $100 million", sourceUrl: "https://www.nytimes.com/2026/12/20/wire-only-story", primary: false }],
    xCopy: "Federal prosecutors fined Example Bank $100 million for sanctions violations. Regulators barred two executives from banking.",
    pipeline: { leadKind: "wire_tip", stakes: { score: 6, threshold: 4, signals: [] } },
  };
  DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES ('wire-only-draft', 1, 'drafted', ?, ?, ?)")
    .run(JSON.stringify(article), stamp, stamp);
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES ('wire-only-draft', 1, 0, ?)")
    .run(JSON.stringify(article));
  const autoRep = await autoAdvance({ DB, POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true" }, NOW);
  assert.equal(autoRep.published, null);
  assert.equal(DB.sql.prepare("SELECT status FROM pipeline_items WHERE slug = 'wire-only-draft'").get().status, "blocked");
});

test("resolveNewsroomLeads tracks unresolved and lowStakes counts cleanly and fails closed", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const stamp = new Date(NOW - 300_000).toISOString();
  DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, published_at, seen_at, created_at, updated_at) VALUES ('NYT', ?, 'c1', ?, ?, ?, ?, ?)")
    .run("https://www.nytimes.com/2026/12/20/low-stakes", "Local town holds annual winter parade", stamp, stamp, stamp, stamp);
  DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, published_at, seen_at, created_at, updated_at) VALUES ('BBC', ?, 'c2', ?, ?, ?, ?, ?)")
    .run("https://www.bbc.com/news/unmatched-sanctions", "DOJ indicts GhostCorp in $80 million sanctions fraud", stamp, stamp, stamp, stamp);

  strictFetch(t, async (url) => {
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) return Response.json({ results: [] });
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) return new Response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>", { headers: { "content-type": "application/atom+xml" } });
  });

  const rep = await resolveNewsroomLeads({ DB }, NOW);
  assert.equal(rep.checked, 2);
  assert.equal(rep.resolved, 0);
  assert.equal(rep.lowStakes, 1);
  assert.equal(rep.unresolved, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM leads").get().n, 0);
});
