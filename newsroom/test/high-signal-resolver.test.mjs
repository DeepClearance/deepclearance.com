import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, isPrimaryUrl } from "../pipeline/config.mjs";
import { SYSTEM_PROMPT } from "../pipeline/draft.mjs";
import { congressApiUrl, courtListenerApiUrl, fetchEvidence, isAppShell } from "../pipeline/evidence.mjs";
import { parseFeed } from "../pipeline/feeds.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { extractLeadSignals, recordMatchesSignals, resolvePrimarySource } from "../pipeline/lead-resolver.mjs";
import { parseBillRef, routeRegistries } from "../pipeline/registries.mjs";
import { substanceReason } from "../pipeline/quality.mjs";
import { readLeadAccounts } from "../pipeline/x-leads.mjs";
import { resolveNewsroomLeads } from "../pipeline/claims.mjs";
import { settingsStore } from "../pipeline/settings.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const NOW = Date.parse("2026-12-18T16:00:00Z");

test("high-signal Congress.gov, GovInfo, and CourtListener feeds are configured under primaryDomains", () => {
  const { sources, primaryDomains } = loadConfig({});
  const ids = new Set(sources.map((s) => s.id));
  for (const id of [
    "congress-presented", "congress-house-floor", "congress-senate-floor",
    "govinfo-bills", "govinfo-plaw",
    "courtlistener-dcd-dockets", "courtlistener-nysd-dockets",
    "courtlistener-dcd-opinions", "courtlistener-nysd-opinions",
  ]) {
    assert.ok(ids.has(id), "missing feed " + id);
    const feed = sources.find((s) => s.id === id);
    assert.ok(isPrimaryUrl(feed.url, primaryDomains), id + " not primary");
  }
  assert.ok(primaryDomains.includes("courtlistener.com"));
  assert.ok(primaryDomains.includes("congress.gov"));
  assert.ok(primaryDomains.includes("govinfo.gov"));
});

test("Congress.gov RSS and CourtListener Atom feeds parse into structured leads", () => {
  const congressRss = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title>H.R. 185 - Epstein Files Transparency Act II</title>
    <link>https://www.congress.gov/bill/119th-congress/house-bill/185</link>
    <description>Presented to President.</description>
    <pubDate>Thu, 17 Dec 2026 18:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const bills = parseFeed(congressRss);
  assert.equal(bills.length, 1);
  assert.equal(bills[0].url, "https://www.congress.gov/bill/119th-congress/house-bill/185");

  const clAtom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title>TAX ANALYSTS v. INTERNAL REVENUE SERVICE</title>
    <link href="https://www.courtlistener.com/docket/70230199/tax-analysts-v-internal-revenue-service/" rel="alternate"/>
    <published>2026-12-18T00:00:00-05:00</published>
    <summary type="html">&lt;p&gt;Order granting summary judgment in part.&lt;/p&gt;</summary></entry>
  </feed>`;
  const dockets = parseFeed(clAtom);
  assert.equal(dockets.length, 1);
  assert.ok(dockets[0].url.startsWith("https://www.courtlistener.com/docket/70230199/"));
  assert.match(dockets[0].summary, /Order granting summary judgment/);
});

test("evidence adapters: Congress.gov API, optional CourtListener token, and Cloudflare shell block", async (t) => {
  assert.equal(
    congressApiUrl("https://www.congress.gov/bill/119th-congress/house-bill/185"),
    "https://api.congress.gov/v3/bill/119/hr/185?api_key=DEMO_KEY&format=json",
  );
  assert.equal(
    congressApiUrl("https://www.congress.gov/bill/119th-congress/senate-bill/6019", { CONGRESS_API_KEY: "my-key" }),
    "https://api.congress.gov/v3/bill/119/s/6019?api_key=my-key&format=json",
  );
  assert.equal(courtListenerApiUrl("https://www.courtlistener.com/docket/70230199/tax-analysts/", {}), null);
  assert.equal(
    courtListenerApiUrl("https://www.courtlistener.com/docket/70230199/tax-analysts/", { COURTLISTENER_TOKEN: "tok" }),
    "https://www.courtlistener.com/api/rest/v4/dockets/70230199/",
  );
  assert.equal(isAppShell("Just a moment... Enable JavaScript and cookies to continue"), true);

  const authHeaders = [];
  strictFetch(t, async (url, init = {}) => {
    if (url.startsWith("https://api.congress.gov/v3/bill/119/hr/185")) {
      return Response.json({
        bill: {
          congress: 119, type: "HR", number: "185", title: "Epstein Files Transparency Act II",
          originChamber: "House", introducedDate: "2025-01-03",
          sponsors: [{ fullName: "Rep. McGovern, James P." }],
          latestAction: { actionDate: "2026-12-17", text: "Message on Senate action sent to the House." },
        },
      });
    }
    if (url === "https://www.courtlistener.com/api/rest/v4/dockets/70230199/") {
      authHeaders.push(init.headers?.authorization || "");
      return Response.json({
        case_name: "Tax Analysts v. Internal Revenue Service",
        docket_number: "1:25-cv-01234", court: "dcd", date_filed: "2025-04-01",
        nature_of_suit: "895 Freedom of Information Act",
      });
    }
  });

  const billEv = await fetchEvidence("https://www.congress.gov/bill/119th-congress/house-bill/185", () => new Date(NOW));
  assert.equal(billEv.ok, true);
  assert.equal(billEv.finalUrl, "https://www.congress.gov/bill/119th-congress/house-bill/185");
  assert.match(billEv.text, /Epstein Files Transparency Act II/);

  const clEv = await fetchEvidence("https://www.courtlistener.com/docket/70230199/tax-analysts/", () => new Date(NOW), { COURTLISTENER_TOKEN: "secret-tok" });
  assert.equal(clEv.ok, true);
  assert.equal(clEv.finalUrl, "https://www.courtlistener.com/docket/70230199/tax-analysts/");
  assert.equal(authHeaders[0], "Token secret-tok");
  assert.match(clEv.text, /Tax Analysts v. Internal Revenue Service/);
});

test("signal extraction and routing for bills, dockets, DOJ enforcement, and vague tweets", () => {
  assert.deepEqual(parseBillRef("President vetoed H.R. 185 today")?.display, "H.R. 185");
  assert.deepEqual(parseBillRef("Senate passed S. 6019 in the 119th Congress")?.type, "s");

  const billSig = extractLeadSignals("JUST IN: President vetoed H.R. 185 Epstein Files Transparency Act II");
  assert.equal(billSig.claimType, "legislation");
  assert.equal(billSig.billRef?.number, "185");
  assert.deepEqual(routeRegistries(billSig), ["congress", "whitehouse"]);

  const courtSig = extractLeadSignals("BREAKING: Federal judge rules in Tax Analysts v. IRS (1:25-cv-01234)");
  assert.equal(courtSig.claimType, "court");
  assert.equal(courtSig.docketRef, "1:25-cv-01234");
  assert.equal(courtSig.caseName, "Tax Analysts v. IRS");
  assert.deepEqual(routeRegistries(courtSig), ["courtlistener", "doj"]);

  const dojSig = extractLeadSignals("JUST IN: DOJ reaches $964M settlement with Block Inc. over AML failures");
  assert.equal(dojSig.claimType, "enforcement");
  assert.ok(dojSig.entities[0].includes("Block"));
  assert.deepEqual(routeRegistries(dojSig), ["doj", "courtlistener"]);

  const vague = extractLeadSignals("JUST IN: market moves sharply");
  assert.equal(vague.entities.length, 0);
  assert.deepEqual(routeRegistries(vague), []);
});

test("linkless X-lead resolution: verified primary source kept; unresolved skipped fail-closed", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const settings = settingsStore({ DB });
  const { primaryDomains } = loadConfig({});
  const dojPublicUrl = "https://www.justice.gov/opa/pr/block-inc-agrees-964m-penalty";
  const congressPublicUrl = "https://www.congress.gov/bill/119th-congress/house-bill/185";

  strictFetch(t, async (url) => {
    if (url.startsWith("https://api.x.com/2/users/1200616796295847936/tweets")) {
      return Response.json({
        data: [
          { id: "101", text: "JUST IN: President vetoed H.R. 185 Epstein Files Transparency Act II", created_at: "2026-12-18T15:00:00Z", entities: {} },
          { id: "102", text: "BREAKING: DOJ reaches $964M settlement with Block Inc. over AML failures", created_at: "2026-12-18T15:05:00Z", entities: {} },
          { id: "103", text: "BREAKING: DOJ indicts Phantom Corp over mystery allegations", created_at: "2026-12-18T15:10:00Z", entities: {} },
        ],
        meta: { newest_id: "103" },
      });
    }
    if (url.startsWith("https://api.congress.gov/v3/bill/119/hr/185")) {
      return Response.json({
        bill: {
          congress: 119, type: "HR", number: "185", title: "Epstein Files Transparency Act II",
          latestAction: { actionDate: "2026-12-17", text: "Vetoed by President." },
        },
      });
    }
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json") && url.includes("Block")) {
      return Response.json({
        results: [{
          title: "Block Inc. Agrees to $964M Penalty",
          url: dojPublicUrl,
          body: "<p>The Justice Department announced Block Inc. agreed to pay a $964 million penalty for Bank Secrecy Act violations.</p>",
        }],
      });
    }
    if (url === dojPublicUrl) {
      return new Response("<html><body><p>The Justice Department announced Block Inc. agreed to pay a $964 million penalty for Bank Secrecy Act violations.</p></body></html>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json") && url.includes("Phantom")) {
      return Response.json({ results: [] });
    }
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) {
      return new Response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>", { headers: { "content-type": "application/atom+xml" } });
    }
  });

  const env = { DB, X_BEARER_TOKEN: "bearer" };
  const leads = await readLeadAccounts(env, [{ id: "1200616796295847936", username: "unusual_whales" }], primaryDomains, settings, { maxResolve: 5 });
  assert.equal(leads.length, 2, "two resolved to verified primary sources; unresolved Phantom Corp skipped fail-closed");
  assert.equal(leads[0].url, congressPublicUrl);
  assert.equal(leads[0].kind, "x");
  assert.equal(leads[0].via, "https://x.com/unusual_whales/status/101");
  assert.equal(leads[1].url, dojPublicUrl);
  assert.equal(leads[1].via, "https://x.com/unusual_whales/status/102");
  for (const lead of leads) assert.ok(isPrimaryUrl(lead.url, primaryDomains), "never cites X post");
});

test("fail-closed: resolver rejects unrelated entity matches and non-primary URLs", async (t) => {
  const { primaryDomains } = loadConfig({});
  assert.equal(
    recordMatchesSignals(
      { ok: true, pdfOnly: false, finalUrl: "https://www.justice.gov/opa/pr/other", text: "Department of Justice charged Unrelated LLC with tax fraud." },
      extractLeadSignals("DOJ charged Block Inc. over compliance"),
    ),
    false,
    "agency word alone must not match an unrelated company",
  );

  strictFetch(t, async (url) => {
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) {
      return Response.json({ results: [{ title: "Block Inc. news", url: "https://example.com/blog/block", body: "Block Inc. paid $964M." }] });
    }
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) {
      return new Response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>", { headers: { "content-type": "application/atom+xml" } });
    }
  });
  const res = await resolvePrimarySource({ title: "DOJ charged Block Inc. over compliance" }, primaryDomains, {}, () => new Date(NOW));
  assert.equal(res, null, "non-primary URL must be rejected fail-closed");
});

test("newsroom RSS linkless primary-source resolution stores verified primary URL in leads", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const stamp = new Date(NOW - 300_000).toISOString();
  DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, published_at, seen_at, created_at, updated_at) VALUES ('NYT', ?, 'h1', ?, ?, ?, ?, ?)")
    .run("https://www.nytimes.com/2026/12/18/hr185.html", "President vetoes H.R. 185 Epstein Files Transparency Act II", stamp, stamp, stamp, stamp);
  DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, published_at, seen_at, created_at, updated_at) VALUES ('Politico', ?, 'h2', ?, ?, ?, ?, ?)")
    .run("https://www.politico.com/2026/12/18/unmatched.html", "DOJ investigates Unmatched Widget Corp", stamp, stamp, stamp, stamp);

  strictFetch(t, async (url) => {
    if (url.startsWith("https://api.congress.gov/v3/bill/119/hr/185")) {
      return Response.json({
        bill: { congress: 119, type: "HR", number: "185", title: "Epstein Files Transparency Act II", latestAction: { actionDate: "2026-12-17", text: "Vetoed." } },
      });
    }
    if (url.startsWith("https://www.justice.gov/api/v1/press_releases.json")) return Response.json({ results: [] });
    if (url.startsWith("https://www.courtlistener.com/feed/search/")) return new Response("<feed xmlns='http://www.w3.org/2005/Atom'></feed>", { headers: { "content-type": "application/atom+xml" } });
  });

  const rep = await resolveNewsroomLeads({ DB }, NOW);
  assert.equal(rep.checked, 2);
  assert.equal(rep.resolved, 1);
  const leads = DB.sql.prepare("SELECT source_id, kind, url, via FROM leads").all();
  assert.equal(leads.length, 1);
  assert.equal(leads[0].source_id, "news:nyt");
  assert.equal(leads[0].kind, "feed");
  assert.equal(leads[0].url, "https://www.congress.gov/bill/119th-congress/house-bill/185");
  assert.equal(leads[0].via, "https://www.nytimes.com/2026/12/18/hr185.html");
});

// Regression test for Dec 17 11:54 PM Paramaribo bare-headline stub 2133757805131890768.
test("bare one-line headline stubs like 2133757805131890768 are rejected; substantive 2-3 sentence posts pass", () => {
  assert.match(SYSTEM_PROMPT, /two to three substantive sentences/i);
  assert.match(SYSTEM_PROMPT, /never a bare one-line headline/i);

  const stub = {
    url: "https://www.justice.gov/opa/pr/agreement-reached-addressing-unlawful-detention-louisiana",
    title: "Department of Justice Reaches Agreement with Louisiana on Unlawful Detention",
    summary: "The Department of Justice has reached a settlement agreement with Louisiana regarding unlawful detention in the state.",
    paragraphs: ["The Department of Justice reached a settlement agreement with Louisiana concerning unlawful detention."],
    xCopy: "DOJ reaches agreement with Louisiana on unlawful detention",
  };
  assert.match(substanceReason(stub) || "", /bare one-line headline stub/);

  const config = loadConfig({});
  const evidence = [{
    url: stub.url, finalUrl: stub.url, ok: true, status: 200, fetchedAt: "2026-12-18T02:54:00Z", sha256: "b".repeat(64),
    text: "The Department of Justice reached a settlement agreement with Louisiana concerning unlawful detention of prisoners past their release dates.",
  }];
  const check = checkDraft({
    slug: "doj-reaches-agreement-with-louisiana",
    title: stub.title, summary: stub.summary, paragraphs: stub.paragraphs, xCopy: stub.xCopy,
    claims: [{ claim: stub.summary, quote: "reached a settlement agreement with Louisiana concerning unlawful detention", sourceUrl: stub.url }],
  }, evidence, config);
  assert.equal(check.ok, false);
  assert.ok(check.reasons.some((r) => /Low substance:.*bare one-line headline stub/.test(r)));

  // A longer 1-sentence copy that merely repeats the headline is also rejected.
  const repeated = substanceReason({
    url: stub.url,
    title: "Department of Justice Reaches Comprehensive Federal Settlement Agreement with Louisiana Officials on Unlawful Prisoner Detention Practices",
    xCopy: "Department of Justice reaches comprehensive federal settlement agreement with Louisiana officials on unlawful prisoner detention practices.",
  });
  assert.match(repeated || "", /merely repeats the headline/);

  // A substantive 2-sentence post (~190 chars) passes cleanly.
  const good = substanceReason({
    url: stub.url,
    title: stub.title,
    summary: stub.summary,
    xCopy: "The Justice Department reached a settlement with Louisiana after finding state prisons held inmates past their release dates. The agreement sets new release audits and court-monitored compliance deadlines.",
  });
  assert.equal(good, null);
});
