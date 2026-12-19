import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { d1, strictFetch } from "./helpers.mjs";
import {
  editorialReason, billSubstanceReason, isLegislative, billRef, publishedByGroup, sourceCapReason, capGroup,
} from "../pipeline/editorial.mjs";
import { legislativePlumbingReason } from "../pipeline/quality.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { fetchEvidence } from "../pipeline/evidence.mjs";
import { autoAdvance, monitor } from "../pipeline/run.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/dc-posts-2026-12-19.json", import.meta.url), "utf8"));
const congress = (title, extra = {}) => ({ sourceId: "congress-presented", url: "https://www.congress.gov/bill/119th-congress/senate-bill/1", title, ...extra });

test("legislative feeds and URLs are recognised", () => {
  assert.equal(isLegislative({ sourceId: "govinfo-bills" }), true);
  assert.equal(isLegislative({ url: "https://www.congress.gov/bill/119th-congress/house-bill/7954" }), true);
  assert.equal(isLegislative({ url: "https://www.govinfo.gov/app/details/PLAW-119publ84" }), true);
  assert.equal(isLegislative({ sourceId: "doj-press", url: "https://www.justice.gov/opa/pr/x" }), false);
  assert.deepEqual(billRef("https://www.congress.gov/bill/119th-congress/senate-bill/4631"), { congress: "119", type: "s", number: "4631" });
  assert.deepEqual(billRef("https://www.govinfo.gov/app/details/BILLS-119hr11551ih"), { congress: "119", type: "hr", number: "11551" });
});

test("parks, buffalo, monuments, trust lands, post offices and commemoratives are dropped", () => {
  for (const title of ["Ocmulgee Mounds National Park Redesignation Act", "Indian Buffalo Management Act", "Dolores River National Conservation Area Act",
    "North Dakota Trust Lands Completion Act", "To designate the facility of the United States Postal Service located at 1 Main Street",
    "A bill to award a Congressional Gold Medal to veterans", "American Battlefield Protection Program Amendments Act"]) {
    assert.equal(editorialReason(congress(title))?.code, "off_beat_low_value", title);
  }
});

test("routine introductions and reauthorizations are dropped; beat bills pass", () => {
  assert.equal(editorialReason({ sourceId: "govinfo-bills", url: "https://www.govinfo.gov/app/details/BILLS-119hr11551ih",
    title: "H.R. 11551 (IH) - Commission on the American Workforce Act" })?.code, "routine_introduction");
  assert.equal(editorialReason(congress("Rural Community Hospital Demonstration Program Reauthorization"))?.code, "routine_reauthorization");
  assert.equal(editorialReason(congress("Diversity Jurisdiction Inflation Adjustment Act"))?.code, "off_beat_legislative");
  assert.equal(editorialReason(congress("Expanding Whistleblower Protections for Contractors Act of 2026")), null);
  assert.equal(editorialReason(congress("Falun Gong and Victims of Forced Organ Harvesting Protection Act")), null);
  assert.equal(editorialReason(congress("National Defense Authorization Act for Fiscal Year 2027")), null);
  // A non-legislative agency release is not held to the legislative beat match.
  assert.equal(editorialReason({ sourceId: "doj-press", url: "https://www.justice.gov/opa/pr/man-sentenced", title: "Man sentenced to 17 years" }), null);
  // Intake sees only titles, so the beat match waits for the source text.
  assert.equal(editorialReason(congress("The James T. Woods Act", { requireBeat: false })), null);
});

test("metadata-only bill stubs are rejected; a CRS summary or bill text passes", () => {
  const url = "https://www.congress.gov/bill/119th-congress/senate-bill/4631";
  const meta = "S 4631 (119th Congress): Expanding Whistleblower Protections for Contractors Act of 2026. Sponsor: Sen. Grassley. Latest action (2026-12-18): Presented to President.";
  assert.equal(billSubstanceReason({ url, sourceText: meta })?.code, "metadata_only_bill_stub");
  assert.equal(billSubstanceReason({ url, sourceText: meta + " CRS summary: This bill expands whistleblower protections." }), null);
  assert.equal(billSubstanceReason({ url: "https://www.justice.gov/opa/pr/x", sourceText: "anything" }), null);
});

test("legislative-plumbing captions are rejected; wire-style captions pass", () => {
  for (const copy of [
    "The US Senate presented the James T. Woods Act to the President on Dec. 18. The latest action is the presentation to the President.",
    "The Senate passed the bill. It awaits the President's action.",
    "The House introduced a bill. It was referred to the Committee on Education and Workforce.",
    "The bill was placed on the Senate Legislative Calendar.",
    "The bill was introduced by Rep. Jeff Hurd on March 17.",
    "The latest action marks the end of Congressional consideration.",
  ]) assert.ok(legislativePlumbingReason(copy), copy);
  assert.equal(legislativePlumbingReason("A bill sent to the President would extend whistleblower protections to contractors who refuse an unlawful order. It also bars waiving those protections in arbitration agreements."), null);
  assert.equal(legislativePlumbingReason("The bill would require agencies to publish settlements, and it was introduced by Rep. Palmer."), null);
});

test("source caps: 2 a day for legislative feeds together, 4 a day for any other source", () => {
  const counts = new Map([["legislative", 2], ["doj-press", 3]]);
  assert.equal(sourceCapReason({ sourceId: "govinfo-bills" }, counts)?.code, "source_burst_cap");
  assert.equal(sourceCapReason({ sourceId: "congress-senate-floor" }, counts)?.code, "source_burst_cap");
  assert.equal(sourceCapReason({ sourceId: "doj-press" }, counts), null);
  assert.equal(sourceCapReason({ sourceId: "doj-press" }, new Map([["doj-press", 4]]))?.code, "source_burst_cap");
  assert.equal(sourceCapReason({ sourceId: "sec-press" }, counts), null);
  assert.equal(capGroup("", "https://www.congress.gov/bill/119th-congress/house-bill/1"), "legislative");
  assert.equal(sourceCapReason({ sourceId: "congress-presented" }, new Map([["legislative", 1]]), { legislativePostsPerDay: 1 })?.code, "source_burst_cap");
});

const NOW = Date.parse("2026-12-19T16:00:00Z");
const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3600_000).toISOString();

function seedPublished(DB, slug, sourceId, url, hoursAgo) {
  DB.sql.prepare("INSERT INTO leads (source_id, kind, url, url_hash, title, seen_at, status) VALUES (?, 'feed', ?, ?, ?, ?, 'drafted')")
    .run(sourceId, url, "h-" + slug, slug, iso(hoursAgo));
  const leadId = DB.sql.prepare("SELECT id FROM leads WHERE url_hash = ?").get("h-" + slug).id;
  const article = { slug, title: slug, pipeline: { sourceId, leadUrl: url } };
  DB.sql.prepare("INSERT INTO pipeline_items (slug, lead_id, status, reasons, payload, created_at, updated_at) VALUES (?, ?, 'posted', '[]', ?, ?, ?)")
    .run(slug, leadId, JSON.stringify(article), iso(hoursAgo), iso(hoursAgo));
}

test("publishedByGroup counts the last 24 hours from D1 and groups legislative feeds", async () => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  seedPublished(DB, "a", "congress-presented", "https://www.congress.gov/bill/119th-congress/house-bill/1", 2);
  seedPublished(DB, "b", "govinfo-bills", "https://www.govinfo.gov/app/details/BILLS-119s2es", 20);
  seedPublished(DB, "c", "congress-senate-floor", "https://www.congress.gov/bill/119th-congress/senate-bill/3", 30);
  seedPublished(DB, "d", "doj-press", "https://www.justice.gov/opa/pr/d", 1);
  const counts = await publishedByGroup({ DB }, NOW);
  assert.equal(counts.get("legislative"), 2);
  assert.equal(counts.get("doj-press"), 1);
});

test("draft checks block an off-beat bill, a metadata-only stub and a plumbing caption", () => {
  const url = "https://www.congress.gov/bill/119th-congress/house-bill/7954";
  const evidence = [{ url, finalUrl: url, ok: true, text: "H R 7954: Indian Buffalo Management Act. Latest action: Presented to President.", fetchedAt: iso(0) }];
  const draft = { slug: "buffalo", title: "Indian Buffalo Management Act", summary: "Presented to the President.", paragraphs: ["x"],
    xCopy: "The House passed a buffalo bill. It awaits the President's action.", sourceId: "congress-presented",
    claims: [{ claim: "c", quote: "Indian Buffalo Management Act", sourceUrl: url }] };
  const check = checkDraft(draft, evidence, { primaryDomains: ["congress.gov"], blocklist: [] });
  assert.equal(check.ok, false);
  assert.ok(check.reasons.some((r) => r.includes("off_beat_low_value")), check.reasons.join(" | "));
  assert.ok(check.reasons.some((r) => r.includes("metadata_only_bill_stub")), check.reasons.join(" | "));
  assert.ok(check.reasons.some((r) => r.startsWith("Legislative-plumbing")), check.reasons.join(" | "));
});

test("congress.gov evidence carries the CRS summary", async (t) => {
  strictFetch(t, async (url) => {
    if (url.startsWith("https://api.congress.gov/v3/bill/119/s/4631/summaries")) {
      return Response.json({ summaries: [{ actionDate: "2026-05-22", updateDate: "2026-05-22", text: "<p>This bill expands whistleblower protections.</p>" }] });
    }
    if (url.startsWith("https://api.congress.gov/v3/bill/119/s/4631")) {
      return Response.json({ bill: { type: "S", number: "4631", congress: 119, title: "Expanding Whistleblower Protections for Contractors Act of 2026",
        latestAction: { actionDate: "2026-12-18", text: "Presented to President." } } });
    }
    return null;
  });
  const evidence = await fetchEvidence("https://www.congress.gov/bill/119th-congress/senate-bill/4631", () => new Date(NOW), {});
  assert.match(evidence.text, /CRS summary: This bill expands whistleblower protections\./);
  assert.equal(billSubstanceReason({ url: evidence.finalUrl, sourceText: evidence.text }), null);
});

test("intake does not store off-beat legislative leads", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  strictFetch(t, async (url) => {
    if (url === "https://www.congress.gov/rss/presented-to-president.xml") {
      return new Response("<rss><channel><item><title>S.1787</title><description><![CDATA[Dolores River National Conservation Area Act]]></description><link>https://www.congress.gov/bill/119th-congress/senate-bill/1787</link></item>"
        + "<item><title>S.4631</title><description><![CDATA[Expanding Whistleblower Protections for Contractors Act of 2026]]></description><link>https://www.congress.gov/bill/119th-congress/senate-bill/4631</link></item></channel></rss>",
      { headers: { "content-type": "application/rss+xml" } });
    }
    return null;
  });
  const sources = [{ id: "congress-presented", url: "https://www.congress.gov/rss/presented-to-president.xml" }];
  const report = await monitor({ DB, SOURCES_JSON: JSON.stringify(sources) }, NOW);
  assert.equal(report.offBeat, 1);
  const titles = DB.sql.prepare("SELECT title FROM leads").all().map((row) => row.title);
  assert.deepEqual(titles, ["S.4631"]);
});

// Replays the Dec. 19 posts in posting order through the gate as it now runs: beat gate on the title
// and the CRS summary, provisions check, caption check on the caption that was posted, then the cap.
export function backtest(posts) {
  const published = [];
  return posts.map((post) => {
    const base = { sourceId: post.sourceId, url: post.sourceUrl, title: post.title };
    const reasons = [];
    const intake = editorialReason({ ...base, requireBeat: false });
    const text = post.crsSummary ? "CRS summary: " + post.crsSummary : "";
    const editorial = editorialReason({ ...base, summary: post.summary, text, latestAction: post.latestAction });
    if (intake || editorial) reasons.push((intake || editorial).code);
    const stub = billSubstanceReason({ ...base, sourceText: text });
    if (stub) reasons.push(stub.code);
    const plumbing = legislativePlumbingReason(post.xPost);
    if (plumbing) reasons.push("legislative_plumbing_slop");
    const recent = published.filter((at) => Date.parse(post.postedAt) - at < 86400_000).length;
    if (!reasons.length && recent >= 2) reasons.push("source_burst_cap");
    if (!reasons.length) published.push(Date.parse(post.postedAt));
    return { ...post, decision: reasons.length ? "DROPPED" : "KEPT", reasons, plumbing };
  });
}

test("backtest: the Dec. 19 posts on @deepclearance", () => {
  const results = backtest(fixture.posts);
  assert.equal(results.length, 15);
  const dropped = results.filter((r) => r.decision === "DROPPED");
  assert.equal(dropped.length, 15, results.map((r) => r.slug + " " + r.decision).join("\n"));
  for (const r of results) assert.ok(r.reasons.includes("legislative_plumbing_slop"), r.slug);
  const bySlug = Object.fromEntries(results.map((r) => [r.slug, r.reasons]));
  assert.deepEqual(bySlug["don-young-doug-lamalfa-indian-buffalo-management-act"], ["off_beat_low_value", "legislative_plumbing_slop"]);
  assert.deepEqual(bySlug["dolores-river-national-conservation-area-and-special-management-area-act"], ["off_beat_low_value", "legislative_plumbing_slop"]);
  assert.ok(bySlug["the-james-t-woods-act"].includes("metadata_only_bill_stub"));
  assert.ok(bySlug["h-r-11551-ih-commission-on-the-american-workforce-act"].includes("routine_introduction"));
  // The beat-relevant bills with a CRS summary fail only on the caption that was posted.
  assert.deepEqual(bySlug["expanding-whistleblower-protections-for-contractors-act-of-2026"], ["legislative_plumbing_slop"]);
  assert.deepEqual(bySlug["falun-gong-and-victims-of-forced-organ-harvesting-protection-act"], ["legislative_plumbing_slop"]);
});
