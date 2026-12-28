import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker, { CLAIM_INTAKE_CRON } from "../worker.mjs";
import { loadConfig, isPrimaryUrl } from "../pipeline/config.mjs";
import { SYSTEM_PROMPT } from "../pipeline/draft.mjs";
import { intakeClaims, numbersDisagree, parseNumberWithUnit, processClaims, runClaimIntake, verifyMismatch } from "../pipeline/claims.mjs";
import { fetchRegistryRecords, isPdfResponse, REGISTRY_USER_AGENT, routeRegistries } from "../pipeline/registries.mjs";
import { autoAdvance } from "../pipeline/run.mjs";
import { d1, strictFetch } from "./helpers.mjs";

const NOW = Date.parse("2026-12-17T22:30:00Z");

test("config & wrangler: 7 free newsroom feeds, 6 registry primary domains, and isolated 30-min cron", () => {
  const config = loadConfig({});
  assert.equal(config.claimFeeds.length, 7);
  assert.deepEqual(config.claimFeeds.map((f) => f.outlet), ["NYT", "Politico", "Washington Post", "BBC", "The Guardian", "The Hill", "Al Jazeera"]);
  for (const url of [
    "https://lda.gov/api/v1/filings/",
    "https://efile.fara.gov/api/v1/Registrants/json/Active",
    "https://efts.sec.gov/LATEST/search-index",
    "https://api.usaspending.gov/api/v2/search/spending_by_award/",
    "https://www.federalregister.gov/api/v1/documents.json",
    "https://datatracker.ietf.org/api/v1/doc/document/",
    "https://www.rfc-editor.org/rfc/rfc8032.txt",
  ]) assert.ok(isPrimaryUrl(url, config.primaryDomains), url);
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  assert.ok(toml.includes('crons = ["*/6 * * * *", "*/30 * * * *"]'));
  assert.equal(CLAIM_INTAKE_CRON, "*/30 * * * *");
});

test("cron isolation: */30 runs claim intake without touching */6 pipeline state, and vice versa", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async () => { throw new Error("no network expected with empty feeds"); });
  const env = { DB, SOURCES_JSON: "[]", LEAD_ACCOUNTS_JSON: "[]", CLAIM_FEEDS_JSON: "[]" };
  const wait = [];
  const ctx = { waitUntil: (p) => wait.push(p) };

  await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: NOW }, env, ctx);
  await Promise.all(wait.splice(0));
  assert.ok(DB.sql.prepare("SELECT value FROM settings WHERE key = 'last_claim_run'").get(), "*/30 wrote last_claim_run");
  assert.equal(DB.sql.prepare("SELECT value FROM settings WHERE key = 'last_run'").get(), undefined, "*/30 did not run */6 pipeline");

  await worker.scheduled({ cron: "*/6 * * * *", scheduledTime: NOW + 1000 }, env, ctx);
  await Promise.all(wait.splice(0));
  assert.ok(DB.sql.prepare("SELECT value FROM settings WHERE key = 'last_run'").get(), "*/6 wrote last_run");
});

test("numeric unit parsing and rounding-aware disagreement check", () => {
  assert.equal(parseNumberWithUnit("$1.5 billion").value, 1.5e9);
  assert.equal(parseNumberWithUnit("$400M").value, 4e8);
  assert.equal(parseNumberWithUnit("£4.5bn").currency, "GBP");
  assert.equal(parseNumberWithUnit("75%").kind, "percent");
  assert.equal(numbersDisagree("$1.5 billion", "$1,480,000,000"), false, "within 5% rounding");
  assert.equal(numbersDisagree("$1.5 billion", "$400 million"), true, "beyond rounding");
  assert.equal(numbersDisagree("$1.5 billion", "£400 million"), false, "different currencies not compared");
  assert.equal(numbersDisagree("75%", "40%"), true);
  assert.equal(numbersDisagree("75%", "74%"), false, "within 5% rounding");
  assert.equal(numbersDisagree("$10 million", "10 million"), false, "money vs plain count");
});

test("registry routing maps claim types & keywords to at most two free registries", () => {
  assert.deepEqual(routeRegistries({ claimType: "lobbying", entities: ["Blackstone"], assertion: "lobbying spend" }), ["lda", "fara"]);
  assert.deepEqual(routeRegistries({ claimType: "foreign_agent", entities: ["Example LLC"], assertion: "FARA filing" }), ["fara", "lda"]);
  assert.deepEqual(routeRegistries({ claimType: "deal", entities: ["Howard Lutnick"], assertion: "SEC filing on merger" }), ["edgar", "lda"]);
  assert.deepEqual(routeRegistries({ claimType: "contract", entities: ["Acme"], assertion: "federal contract award" }), ["usaspending"]);
  assert.deepEqual(routeRegistries({ claimType: "rule", entities: ["Commerce"], assertion: "new tariff rule" }), ["federal_register"]);
  assert.deepEqual(routeRegistries({ claimType: "standard", entities: ["RFC 8032"], assertion: "elliptic curve signature" }), ["ietf"]);
  assert.ok(routeRegistries({ claimType: "other", entities: ["Acme"], assertion: "lobbying FARA SEC contract rule RFC 8032" }).length <= 2);
});

test("registries send declared User-Agent and skip PDF-only records in Phase 1", async (t) => {
  const seenUA = [];
  strictFetch(t, async (url, init = {}) => {
    seenUA.push(init.headers?.["user-agent"]);
    if (url.startsWith("https://efts.sec.gov/")) {
      return Response.json({ hits: { total: { value: 1 }, hits: [{ _id: "1", _source: { form: "8-K", file_date: "2026-12-10", display_names: ["Cantor Fitzgerald"], adsh: "0001-26-0001" } }] } });
    }
    if (url.startsWith("https://www.rfc-editor.org/rfc/rfc8032.txt")) {
      return new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
    }
    if (url.startsWith("https://datatracker.ietf.org/")) {
      return Response.json({ objects: [] });
    }
  });
  const edgar = await fetchRegistryRecords(["edgar"], { entities: ["Cantor Fitzgerald"], assertion: "filing" }, () => new Date(NOW));
  assert.equal(edgar.length, 1);
  assert.equal(edgar[0].ok, true);
  assert.equal(seenUA[0], REGISTRY_USER_AGENT);
  assert.ok(edgar[0].sha256 && edgar[0].sha256.length === 64);

  const pdf = await fetchRegistryRecords(["ietf"], { entities: ["RFC 8032"], assertion: "RFC 8032 elliptic curve" }, () => new Date(NOW));
  assert.equal(pdf.length, 1);
  assert.equal(pdf[0].pdfOnly, true);
  assert.equal(pdf[0].ok, false);
  assert.equal(isPdfResponse("https://example.gov/doc.pdf", "text/html"), true);
});

test("strict mismatch gate: pass cases and all fail-closed rejection cases", () => {
  const config = loadConfig({});
  const record = {
    registry: "lda", ok: true, pdfOnly: false,
    url: "https://lda.gov/api/v1/filings/?client_name=Blackstone",
    finalUrl: "https://lda.gov/api/v1/filings/?client_name=Blackstone",
    text: "Senate LDA filings for Blackstone: client BLACKSTONE GROUP; registrant Example Lobbying; period 2026 Q3; amount $400000; issues: tax policy.",
  };
  const claim = { entities: ["Blackstone"], assertion: "Blackstone spent $1.5 million on lobbying in Q3 2026." };
  const passing = {
    status: "contradicted", entityMatch: true, recordsDisagree: false,
    recordUrl: record.finalUrl, quote: "client BLACKSTONE GROUP; registrant Example Lobbying; period 2026 Q3; amount $400000",
    mismatchType: "number", claimNumber: "$1.5 million", recordNumber: "$400,000",
  };
  assert.equal(verifyMismatch(claim, passing, [record], config).ok, true);
  assert.equal(verifyMismatch(claim, { ...passing, status: "narrower_than_claim" }, [record], config).ok, true);

  // Reject: missing record (absence is never a contradiction)
  assert.equal(verifyMismatch(claim, passing, [], config).ok, false);
  assert.match(verifyMismatch(claim, passing, [], config).reasons.join(), /absence of a record is never a contradiction/i);
  // Reject: PDF-only record
  assert.equal(verifyMismatch(claim, passing, [{ ...record, ok: false, pdfOnly: true, text: "" }], config).ok, false);
  // Reject: non-primary domain
  assert.equal(verifyMismatch(claim, passing, [{ ...record, finalUrl: "https://blog.example.com/post" }], config).ok, false);
  // Reject: supported / not_addressed / ambiguous
  for (const status of ["supported", "not_addressed", "ambiguous", "guessed"]) {
    assert.equal(verifyMismatch(claim, { ...passing, status }, [record], config).ok, false, status);
  }
  // Reject: conflicting records
  assert.equal(verifyMismatch(claim, { ...passing, recordsDisagree: true }, [record], config).ok, false);
  // Reject: uncertain entity match or entity absent from record
  assert.equal(verifyMismatch(claim, { ...passing, entityMatch: false }, [record], config).ok, false);
  assert.equal(verifyMismatch({ ...claim, entities: ["Unrelated Corp"] }, passing, [record], config).ok, false);
  // Reject: fabricated quote not in fetched text
  assert.equal(verifyMismatch(claim, { ...passing, quote: "Blackstone spent zero dollars in 2026" }, [record], config).ok, false);
  // Reject: numbers agree within rounding
  assert.equal(verifyMismatch(claim, { ...passing, claimNumber: "$410,000", recordNumber: "$400,000" }, [record], config).ok, false);
});

test("intakeClaims dedupes newsroom RSS items, skips stale items, and stores URL as claim_url only", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const freshDate = new Date(NOW - 3600_000).toUTCString();
  const staleDate = new Date(NOW - 48 * 3600_000).toUTCString();
  const rss = `<rss><channel>
    <item><title>Blackstone spent $1.5M on Q3 lobbying</title><link>https://www.nytimes.com/2026/12/17/story.html?utm_source=rss</link><description>Report cites $1.5 million.</description><pubDate>${freshDate}</pubDate></item>
    <item><title>Blackstone spent $1.5M on Q3 lobbying</title><link>https://www.nytimes.com/2026/12/17/story.html</link><description>Report cites $1.5 million.</description><pubDate>${freshDate}</pubDate></item>
    <item><title>Old story</title><link>https://www.nytimes.com/2026/12/10/old.html</link><description>Old.</description><pubDate>${staleDate}</pubDate></item>
  </channel></rss>`;
  strictFetch(t, async (url) => {
    if (url === "https://rss.nytimes.com/test.xml") return new Response(rss, { headers: { "content-type": "application/xml" } });
  });
  const env = { DB, CLAIM_FEEDS_JSON: JSON.stringify([{ id: "nyt", outlet: "NYT", url: "https://rss.nytimes.com/test.xml" }]) };
  const rep = await intakeClaims(env, NOW);
  assert.equal(rep.feeds, 1);
  assert.equal(rep.newClaims, 1);
  const rows = DB.sql.prepare("SELECT outlet, claim_url, status FROM claims").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outlet, "NYT");
  assert.equal(rows[0].claim_url, "https://www.nytimes.com/2026/12/17/story.html");
  assert.equal(rows[0].status, "new");
});

test("end-to-end processClaims queues verified Tier-1 draft for editor; autoAdvance NEVER auto-publishes it", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const ldaUrl = "https://lda.gov/api/v1/filings/?client_name=Blackstone&page_size=5";
  let llmCall = 0;
  strictFetch(t, async (url) => {
    if (url === ldaUrl) {
      return Response.json({
        count: 1,
        results: [{
          filing_uuid: "uuid-1", filing_year: 2026, filing_period_display: "3rd Quarter",
          income: "400000", client: { name: "BLACKSTONE GROUP" }, registrant: { name: "Example Lobbying" },
          lobbying_activities: [{ description: "tax policy" }],
        }],
      });
    }
    if (url === "https://api.openai.com/v1/chat/completions") {
      llmCall++;
      if (llmCall === 1) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          checkable: true, entities: ["Blackstone"], assertion: "Blackstone spent $1.5 million on Q3 2026 lobbying.",
          dates: ["2026 Q3"], numbers: ["$1.5 million"], claimType: "lobbying",
        }) } }] });
      }
      if (llmCall === 2) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          status: "contradicted", entityMatch: true, recordsDisagree: false, recordUrl: ldaUrl,
          quote: "client BLACKSTONE GROUP; registrant Example Lobbying; period 2026 3rd Quarter; amount $400000",
          mismatchType: "number", claimNumber: "$1.5 million", recordNumber: "$400,000",
          explanation: "The filing reports $400,000 rather than $1.5 million.",
        }) } }] });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        title: "Senate Lobbying Filing Lists $400,000 for Blackstone in Q3 2026",
        summary: "The Senate lobbying record reports $400,000 rather than $1.5 million.",
        paragraphs: ["A Senate lobbying disclosure for Blackstone Group lists $400,000 for the third quarter of 2026."],
        xCopy: "A report put Blackstone's Q3 lobbying at $1.5 million. The Senate LDA (Lobbying Disclosure Act) filing lists $400,000 for the third quarter of 2026.",
        move: "correction", correctsCirculatingClaim: true, scaleFigure: "$400,000",
        claims: [{ claim: "The filing lists $400,000.", quote: "client BLACKSTONE GROUP; registrant Example Lobbying; period 2026 3rd Quarter; amount $400000", sourceUrl: ldaUrl }],
        limits: "Reflects the single third-quarter filing returned by the registry.",
      }) } }] });
    }
    if (url.startsWith("https://api.github.com/")) return new Response(null, { status: 204 });
  });

  const stamp = new Date(NOW - 60_000).toISOString();
  DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("NYT", "https://www.nytimes.com/2026/12/17/story.html", "hash1", "Blackstone spent $1.5 million on Q3 2026 lobbying.", stamp, stamp, stamp);

  const env = { DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k", POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true", CADENCE_JSON: JSON.stringify({ minStakesScore: 0 }) };
  const proc = await processClaims(env, NOW);
  assert.equal(proc.queued, 1);
  assert.equal(proc.rejected, 0);

  const claimRow = DB.sql.prepare("SELECT status, verdict, draft_slug, record_sha256 FROM claims").get();
  assert.equal(claimRow.status, "queued");
  assert.equal(claimRow.verdict, "contradicted");
  assert.ok(claimRow.record_sha256 && claimRow.record_sha256.length === 64);

  const item = DB.sql.prepare("SELECT slug, status, payload FROM pipeline_items WHERE slug = ?").get(claimRow.draft_slug);
  assert.equal(item.status, "drafted");
  const payload = JSON.parse(item.payload);
  assert.equal(payload.priority.tier, 1);
  assert.equal(payload.pipeline.queueOnly, true);
  assert.equal(payload.pipeline.track, "claim-to-record");

  // Even in full auto mode, autoAdvance MUST NOT publish the claim-to-record draft.
  const auto1 = await autoAdvance(env, NOW + 1000);
  assert.equal(auto1.published, null, "claim-to-record draft must never be auto-published");
  assert.equal(DB.sql.prepare("SELECT status FROM pipeline_items WHERE slug = ?").get(claimRow.draft_slug).status, "drafted", "remains in editor queue");

  // And if a normal Tier-4 draft exists alongside it, autoAdvance publishes the normal one and leaves Tier-1 claim correction queued.
  DB.sql.prepare("INSERT INTO leads (id, source_id, kind, url, url_hash, title, seen_at, status) VALUES (1, 'doj', 'feed', 'https://www.justice.gov/opa/pr/normal', 'h1', 'Normal release', ?, 'drafted')").run(stamp);
  const normalArticle = { slug: "justice-department-release", title: "Justice Department Release", summary: "Summary.", date: "2026-12-08", paragraphs: ["Body."], sources: [{ title: "doj", url: "https://www.justice.gov/opa/pr/normal", text: "The Justice Department announced a federal enforcement settlement today." }], xCopy: "The Justice Department announced a federal enforcement settlement today. Court records outline the compliance terms and reporting requirements.", priority: { tier: 4, move: "narrower_record", scale: null } };
  DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, payload, created_at, updated_at) VALUES ('justice-department-release', 1, 'drafted', ?, ?, ?)").run(JSON.stringify(normalArticle), stamp, stamp);
  DB.sql.prepare("INSERT INTO editions (slug, revision, published, content) VALUES ('justice-department-release', 1, 0, ?)").run(JSON.stringify(normalArticle));

  const auto2 = await autoAdvance(env, NOW + 2000);
  assert.equal(auto2.published, "justice-department-release");
  assert.equal(DB.sql.prepare("SELECT status FROM pipeline_items WHERE slug = ?").get(claimRow.draft_slug).status, "drafted", "claim correction still untouched in editor queue");
});

test("processClaims respects claimsPerRun budget cap and rejects drafts failing existing guardrails", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const ldaUrl = "https://lda.gov/api/v1/filings/?client_name=Acme&page_size=5";
  let llmCall = 0;
  strictFetch(t, async (url) => {
    if (url === ldaUrl) {
      return Response.json({ count: 1, results: [{ filing_uuid: "u1", filing_year: 2026, filing_period_display: "Q3", income: "100000", client: { name: "ACME CORP" }, registrant: { name: "LobbyCo" }, lobbying_activities: [] }] });
    }
    if (url === "https://api.openai.com/v1/chat/completions") {
      llmCall++;
      if (llmCall % 3 === 1) return Response.json({ choices: [{ message: { content: JSON.stringify({ checkable: true, entities: ["Acme"], assertion: "Acme spent $2 million.", dates: ["2026 Q3"], numbers: ["$2 million"], claimType: "lobbying" }) } }] });
      if (llmCall % 3 === 2) return Response.json({ choices: [{ message: { content: JSON.stringify({ status: "contradicted", entityMatch: true, recordsDisagree: false, recordUrl: ldaUrl, quote: "client ACME CORP; registrant LobbyCo; period 2026 Q3; amount $100000", mismatchType: "number", claimNumber: "$2 million", recordNumber: "$100,000" }) } }] });
      // Bare SEC acronym -> must be rejected by existing guardrails!
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        title: "Acme Lobbying Filing Lists $100,000", summary: "Summary.", paragraphs: ["Body."],
        xCopy: "SEC and LDA filings show Acme spent $100,000, not $2 million.",
        claims: [{ claim: "Lists $100,000.", quote: "client ACME CORP; registrant LobbyCo; period 2026 Q3; amount $100000", sourceUrl: ldaUrl }], limits: "",
      }) } }] });
    }
  });
  const stamp = new Date(NOW - 60_000).toISOString();
  for (let i = 1; i <= 4; i++) {
    DB.sql.prepare("INSERT INTO claims (outlet, claim_url, url_hash, claim_text, seen_at, created_at, updated_at) VALUES ('NYT', ?, ?, 'Acme spent $2 million', ?, ?, ?)")
      .run(`https://www.nytimes.com/${i}`, `h${i}`, stamp, stamp, stamp);
  }
  const rep = await processClaims({ DB, LLM_PROVIDER: "openai", LLM_MODEL: "m", LLM_API_KEY: "k" }, NOW);
  assert.equal(rep.rejected, 3, "capped at 3 claims per run and rejected for bare acronyms");
  assert.equal(rep.queued, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM claims WHERE status = 'new'").get().n, 1, "4th claim left for next run");
  assert.match(DB.sql.prepare("SELECT reason FROM claims WHERE status = 'rejected' LIMIT 1").get().reason, /acronym without a plain description/);
});

test("draft prompt allows naming public officials and public figures when the primary filing names them", () => {
  assert.ok(SYSTEM_PROMPT.includes("private persons' names (public officials and public figures may be named when the primary filing names them)"));
});

test("runClaimIntake auto-creates the claims table and indexes on a fresh D1, with no migration file", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  DB.sql.exec("DROP TABLE IF EXISTS claims");
  assert.equal(DB.sql.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'claims%'").all().length, 0);
  const freshDate = new Date(NOW - 3600_000).toUTCString();
  const rss = `<rss><channel><item><title>Blackstone spent $1.5M on Q3 lobbying</title><link>https://www.nytimes.com/2026/12/17/fresh.html</link><description>Report.</description><pubDate>${freshDate}</pubDate></item></channel></rss>`;
  strictFetch(t, async (url) => {
    if (url === "https://rss.nytimes.com/fresh.xml") return new Response(rss, { headers: { "content-type": "application/xml" } });
  });
  const env = { DB, CLAIM_FEEDS_JSON: JSON.stringify([{ id: "nyt", outlet: "NYT", url: "https://rss.nytimes.com/fresh.xml" }]) };
  const report = await runClaimIntake(env, NOW);
  assert.equal(report.intake.newClaims, 1);
  assert.equal(report.process.skipped, "no LLM configured");
  const names = DB.sql.prepare("SELECT name FROM sqlite_master WHERE name IN ('claims','claims_by_status','claims_by_seen') ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(names, ["claims", "claims_by_seen", "claims_by_status"]);
  // Running again is idempotent and keeps existing rows.
  const again = await runClaimIntake(env, NOW + 1000);
  assert.equal(again.intake.newClaims, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM claims").get().n, 1);
});

test("the auto-created claims table matches claims-schema.sql", async () => {
  const fresh = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  fresh.sql.exec("DROP TABLE claims");
  await runClaimIntake({ DB: fresh, CLAIM_FEEDS_JSON: "[]" }, NOW);
  const migrated = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql", "claims-schema.sql");
  const ddl = (DB) => DB.sql.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'claims%' ORDER BY name").all().map((r) => ({ ...r }));
  assert.deepEqual(ddl(fresh), ddl(migrated));
});
