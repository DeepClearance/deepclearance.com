import { sha256Hex } from "../lib/seal.mjs";
import { attachGeneratedCard } from "./cards.mjs";
import { isPrimaryUrl, loadConfig } from "./config.mjs";
import { canonicalUrl, cleanUrl, similarity, storeLead } from "./dedup.mjs";
import { draftFromEvidence } from "./draft.mjs";
import { normalizeForQuote } from "./evidence.mjs";
import { fetchFeed } from "./feeds.mjs";
import { checkDraft } from "./guardrails.mjs";
import { complete, llmConfigured, parseJsonReply } from "./llm.mjs";
import { draftPriority } from "./priority.mjs";
import { chooseSlug, cleanTitle, fillerReason } from "./quality.mjs";
import { matchWireTipToPrimaryRecord } from "./lead-resolver.mjs";
import { createActiveLookupBudget } from "./active-lookup.mjs";
import { fetchRegistryRecords, routeRegistries } from "./registries.mjs";
import { settingsStore } from "./settings.mjs";

export const DEFAULT_CLAIMS_PER_RUN = 3;
export const PASSING_VERDICTS = new Set(["contradicted", "narrower_than_claim"]);
export const VALID_VERDICTS = new Set(["contradicted", "narrower_than_claim", "supported", "not_addressed", "ambiguous"]);

const paramariboDate = (ms) => new Date(ms - 3 * 3600_000).toISOString().slice(0, 10);

const MULTIPLIERS = {
  k: 1e3, thousand: 1e3,
  m: 1e6, mn: 1e6, million: 1e6,
  b: 1e9, bn: 1e9, billion: 1e9,
  t: 1e12, tn: 1e12, trillion: 1e12,
};

const CURRENCY_MAP = { "$": "USD", usd: "USD", dollars: "USD", dollar: "USD", "£": "GBP", gbp: "GBP", pounds: "GBP", "€": "EUR", eur: "EUR", euros: "EUR" };

// Parses a numeric expression with currency, percent, or scale suffix into a comparable number.
export function parseNumberWithUnit(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  const match = raw.match(/([$£€])?\s*(-?\d[\d,]*(?:\.\d+)?)\s*(%|percent|per cent|trillion|billion|million|thousand|tn|bn|mn|t|b|m|k)?(?:\s*(dollars|dollar|pounds|euros|usd|gbp|eur))?(?![A-Za-z])/i);
  if (!match) return null;
  const base = Number(match[2].replace(/,/g, ""));
  if (!Number.isFinite(base)) return null;
  const unitToken = (match[3] || "").toLowerCase();
  const currencyToken = (match[1] || match[4] || "").toLowerCase();
  if (unitToken === "%" || unitToken === "percent" || unitToken === "per cent") {
    return { value: base, kind: "percent", currency: null, raw };
  }
  const mult = MULTIPLIERS[unitToken] || 1;
  const currency = CURRENCY_MAP[currencyToken] || null;
  return { value: base * mult, kind: currency ? "money" : "count", currency, raw };
}

// Deterministic numeric mismatch check: returns true only when two parsed numbers of the same kind
// (and same currency for money) differ by more than the rounding tolerance (default 5%).
export function numbersDisagree(claimRaw, recordRaw, tolerance = 0.05) {
  const a = parseNumberWithUnit(claimRaw);
  const b = parseNumberWithUnit(recordRaw);
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "money" && a.currency !== b.currency) return false;
  const denom = Math.max(Math.abs(a.value), Math.abs(b.value));
  if (denom === 0) return false;
  return Math.abs(a.value - b.value) / denom > tolerance;
}

function entityAppearsInText(entities, text) {
  const haystack = String(text || "").toLowerCase();
  if (!haystack) return false;
  for (const entity of entities || []) {
    const clean = String(entity || "").trim().toLowerCase();
    if (clean.length >= 3 && haystack.includes(clean)) return true;
    const tokens = clean.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
    if (tokens.length && tokens.every((t) => haystack.includes(t))) return true;
  }
  return false;
}

// Strict, fail-closed mismatch-verification gate.
// Missing, silent, ambiguous, conflicting, uncertain-entity, or PDF-only records are always rejected.
// Absence of a record is NEVER treated as a contradiction.
export function verifyMismatch(claim, verdict, records, config) {
  const reasons = [];
  const list = Array.isArray(records) ? records : [];
  if (!list.length) {
    return { ok: false, reasons: ["No primary record found; absence of a record is never a contradiction."], record: null };
  }
  const nonPdfPrimary = list.filter((item) => item?.ok && !item?.pdfOnly && item?.text
    && isPrimaryUrl(item.finalUrl || item.url, config.primaryDomains));
  if (!nonPdfPrimary.length) {
    const allPdf = list.some((item) => item?.pdfOnly);
    return {
      ok: false,
      reasons: [allPdf ? "PDF-only record skipped in Phase 1." : "No valid non-PDF primary-domain record retrieved."],
      record: null,
    };
  }
  const status = String(verdict?.status || "").toLowerCase().trim();
  if (!VALID_VERDICTS.has(status)) {
    reasons.push("Missing or invalid verdict status.");
  } else if (!PASSING_VERDICTS.has(status)) {
    reasons.push(`Verdict is ${status}; only contradicted or narrower_than_claim passes.`);
  }
  if (verdict?.recordsDisagree === true) {
    reasons.push("Primary records disagree; held.");
  }
  const cited = nonPdfPrimary.find((item) => item.finalUrl === verdict?.recordUrl || item.url === verdict?.recordUrl) || nonPdfPrimary[0];
  if (verdict?.entityMatch !== true || !entityAppearsInText(claim?.entities, cited.text)) {
    reasons.push("Entity match uncertain in primary record.");
  }
  const quote = String(verdict?.quote || "").trim();
  const normQuote = normalizeForQuote(quote);
  if (normQuote.length < 12 || !normalizeForQuote(cited.text).includes(normQuote)) {
    reasons.push("Verbatim quote not found in fetched primary record.");
  }
  if (verdict?.mismatchType === "number" || (verdict?.claimNumber && verdict?.recordNumber)) {
    if (!numbersDisagree(verdict?.claimNumber, verdict?.recordNumber)) {
      reasons.push("Numbers agree within rounding or could not be compared.");
    }
  }
  return { ok: reasons.length === 0, reasons, record: reasons.length === 0 ? cited : null };
}

const NORMALIZE_PROMPT = `Extract one checkable factual claim from a newsroom headline and summary.
Reply with JSON only:
{"checkable": true, "entities": ["exact person, company, agency, or RFC name"], "assertion": "one concrete factual assertion that can be checked against public records", "dates": ["YYYY-MM-DD or period"], "numbers": ["exact numbers with units if stated"], "claimType": "one of: lobbying, foreign_agent, filing, deal, corporate, spending, contract, money, rule, regulation, standard, technical, other"}
Set checkable to false for opinion, predictions, routine sports/culture, or vague headlines with no named entity and no checkable assertion.`;

const VERIFY_PROMPT = `Compare a circulating media claim strictly against the fetched primary public record(s).
Never assume hidden motives. Absence of a detail is NOT a contradiction unless the record explicitly states a conflicting fact or narrower scope.
Reply with JSON only:
{"status": "one of: contradicted, narrower_than_claim, supported, not_addressed, ambiguous",
 "entityMatch": true,
 "recordsDisagree": false,
 "recordUrl": "exact URL of the primary record supporting the verdict",
 "quote": "exact verbatim words copied from the primary record containing the differing fact or figure",
 "mismatchType": "one of: number, fact, scope, none",
 "claimNumber": "number with unit from the claim if comparing numbers, else empty string",
 "recordNumber": "number with unit from the primary record if comparing numbers, else empty string",
 "explanation": "one plain sentence explaining the difference or why it does not pass"}`;

// The claims table (claims-schema.sql) is created by the Worker itself, so no manual D1 migration is
// needed after deploy. Cached per database binding in the isolate; a failure clears the cache so the next run retries.
const claimsSchemaReady = new WeakMap();
export function ensureClaimsSchema(env) {
  const db = env.DB;
  if (!claimsSchemaReady.has(db)) {
    const ready = (async () => {
      await db.prepare(CLAIMS_TABLE).run();
      await db.prepare("CREATE INDEX IF NOT EXISTS claims_by_status ON claims (status, id)").run();
      await db.prepare("CREATE INDEX IF NOT EXISTS claims_by_seen ON claims (seen_at)").run();
    })().catch((error) => { claimsSchemaReady.delete(db); throw error; });
    claimsSchemaReady.set(db, ready);
  }
  return claimsSchemaReady.get(db);
}

const CLAIMS_TABLE = `CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outlet TEXT NOT NULL,
  claim_url TEXT NOT NULL,
  url_hash TEXT NOT NULL UNIQUE,
  claim_text TEXT NOT NULL,
  published_at TEXT,
  seen_at TEXT NOT NULL,
  entities TEXT,
  assertion TEXT,
  numbers TEXT,
  claim_type TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','queued','rejected','skipped','failed')),
  registry TEXT,
  record_url TEXT,
  record_sha256 TEXT,
  verdict TEXT,
  quote TEXT,
  reason TEXT,
  draft_slug TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

export async function normalizeClaim(env, claim) {
  const user = `OUTLET: ${claim.outlet}\nCLAIM TEXT: ${claim.claim_text}\nPUBLISHED: ${claim.published_at || "unknown"}`;
  const reply = await complete(env, NORMALIZE_PROMPT, user);
  if (reply === null) return null;
  const parsed = parseJsonReply(reply);
  if (!parsed || typeof parsed !== "object") return null;
  return {
    checkable: Boolean(parsed.checkable),
    entities: Array.isArray(parsed.entities) ? parsed.entities.map((e) => String(e).trim()).filter(Boolean).slice(0, 6) : [],
    assertion: String(parsed.assertion || "").trim().slice(0, 500),
    dates: Array.isArray(parsed.dates) ? parsed.dates.map((d) => String(d).trim()).filter(Boolean).slice(0, 4) : [],
    numbers: Array.isArray(parsed.numbers) ? parsed.numbers.map((n) => String(n).trim()).filter(Boolean).slice(0, 4) : [],
    claimType: String(parsed.claimType || "other").toLowerCase().trim(),
  };
}

export async function verifyClaimWithLlm(env, claim, normalized, records) {
  const user = `CIRCULATING CLAIM (${claim.outlet}, NOT a primary source): ${claim.claim_text}\nASSERTION: ${normalized.assertion}\nENTITIES: ${normalized.entities.join(", ")}\n\n`
    + records.map((item, i) => `PRIMARY RECORD ${i + 1} (${item.registry}): ${item.finalUrl}\nFETCHED: ${item.fetchedAt}\nTEXT:\n${item.text.slice(0, 12000)}`).join("\n\n");
  const reply = await complete(env, VERIFY_PROMPT, user);
  if (reply === null) return null;
  return parseJsonReply(reply);
}

// 1. Intake: poll the free newsroom RSS feeds and dedupe into the claims table.
// Article URLs are stored strictly as claim_url (circulating claim), never as primary sources.
export async function intakeClaims(env, now = Date.now()) {
  const config = loadConfig(env);
  const report = { feeds: 0, feedErrors: [], newClaims: 0 };
  const maxAge = now - config.cadence.leadMaxAgeHours * 3600_000;
  const recent = await env.DB.prepare("SELECT claim_text FROM claims WHERE seen_at >= ? ORDER BY id DESC LIMIT 300")
    .bind(new Date(now - 48 * 3600_000).toISOString()).all();
  const seenTexts = recent.results.map((r) => r.claim_text);

  for (const feed of config.claimFeeds || []) {
    try {
      const items = await fetchFeed(feed);
      report.feeds++;
      for (const item of items) {
        if (item.publishedAt && Date.parse(item.publishedAt) < maxAge) continue;
        const text = [item.title, item.summary].filter(Boolean).join(" — ").slice(0, 1000);
        if (!text || seenTexts.some((prev) => similarity(prev, text) >= 0.8)) continue;
        let url, urlHash;
        try {
          url = cleanUrl(item.url);
          urlHash = await sha256Hex(canonicalUrl(item.url));
        } catch { continue; }
        const stamp = new Date(now).toISOString();
        const res = await env.DB.prepare(
          "INSERT OR IGNORE INTO claims (outlet, claim_url, url_hash, claim_text, published_at, seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(feed.outlet || feed.id, url, urlHash, text, item.publishedAt || null, stamp, stamp, stamp).run();
        if (res.meta.changes) {
          seenTexts.push(text);
          report.newClaims++;
        }
      }
    } catch (error) {
      report.feedErrors.push(`${feed.id}: ${error.message}`);
    }
  }
  return report;
}

async function uniqueSlug(env, slug) {
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? slug : `${slug.slice(0, 95)}-${n}`;
    const taken = await env.DB.prepare("SELECT 1 FROM editions WHERE slug = ? UNION SELECT 1 FROM pipeline_items WHERE slug = ? LIMIT 1")
      .bind(candidate, candidate).first();
    if (!taken) return candidate;
  }
  throw new Error("No free slug.");
}

// 2. Process: normalize up to claimsPerRun fresh claims, query free primary registries,
// enforce strict mismatch gate, and queue passing Tier-1 drafts for the editor (NEVER auto-posted).
export async function processClaims(env, now = Date.now()) {
  if (!llmConfigured(env)) return { queued: 0, rejected: 0, skipped: "no LLM configured", failed: 0 };
  const config = loadConfig(env);
  const limit = Math.max(1, Number(config.cadence.claimsPerRun) || DEFAULT_CLAIMS_PER_RUN);
  const cutoff = new Date(now - config.cadence.leadMaxAgeHours * 3600_000).toISOString();
  const { results: claims } = await env.DB.prepare(
    "SELECT * FROM claims WHERE status = 'new' AND seen_at >= ? ORDER BY id DESC LIMIT ?",
  ).bind(cutoff, limit).all();

  const report = { queued: 0, rejected: 0, skipped: 0, failed: 0 };
  for (const claim of claims) {
    const stamp = () => new Date(now).toISOString();
    const update = (fields) => env.DB.prepare(
      "UPDATE claims SET status = ?, entities = COALESCE(?, entities), assertion = COALESCE(?, assertion), numbers = COALESCE(?, numbers), claim_type = COALESCE(?, claim_type), registry = COALESCE(?, registry), record_url = COALESCE(?, record_url), record_sha256 = COALESCE(?, record_sha256), verdict = COALESCE(?, verdict), quote = COALESCE(?, quote), reason = ?, draft_slug = COALESCE(?, draft_slug), updated_at = ? WHERE id = ?",
    ).bind(
      fields.status, fields.entities ?? null, fields.assertion ?? null, fields.numbers ?? null, fields.claimType ?? null,
      fields.registry ?? null, fields.recordUrl ?? null, fields.recordSha256 ?? null, fields.verdict ?? null,
      fields.quote ?? null, fields.reason ?? null, fields.draftSlug ?? null, stamp(), claim.id,
    ).run();

    try {
      const normalized = await normalizeClaim(env, claim);
      if (!normalized || !normalized.checkable || !normalized.entities.length || !normalized.assertion) {
        await update({ status: "skipped", reason: "Not a checkable factual claim." });
        report.skipped++;
        continue;
      }
      const registries = routeRegistries(normalized);
      if (!registries.length) {
        await update({
          status: "skipped", entities: JSON.stringify(normalized.entities), assertion: normalized.assertion,
          numbers: JSON.stringify(normalized.numbers), claimType: normalized.claimType,
          reason: "No free Phase-1 registry matched claim type.",
        });
        report.skipped++;
        continue;
      }
      const records = await fetchRegistryRecords(registries, normalized, () => new Date(now), env);
      const nonPdf = records.filter((r) => r.ok && !r.pdfOnly && r.text);
      const verdict = nonPdf.length ? await verifyClaimWithLlm(env, claim, normalized, nonPdf) : null;
      const gate = verifyMismatch(normalized, verdict, records, config);
      if (!gate.ok) {
        await update({
          status: "rejected", entities: JSON.stringify(normalized.entities), assertion: normalized.assertion,
          numbers: JSON.stringify(normalized.numbers), claimType: normalized.claimType,
          registry: registries.join(","), verdict: verdict?.status || null, quote: verdict?.quote || null,
          reason: gate.reasons.join(" ").slice(0, 500),
        });
        report.rejected++;
        continue;
      }
      const record = gate.record;
      const pseudoLead = {
        id: -claim.id, kind: "claim", outlet: claim.outlet, source_id: `claim:${claim.outlet.toLowerCase()}`,
        title: claim.claim_text, url: record.finalUrl, via: claim.claim_url,
      };
      const draft = await draftFromEvidence(env, pseudoLead, [record]);
      if (!draft) {
        await update({ status: "skipped", reason: "no LLM configured" });
        report.skipped++;
        continue;
      }
      draft.title = cleanTitle(draft.title);
      draft.slug = chooseSlug(draft.slug, draft.title);
      draft.correctsCirculatingClaim = true;
      draft.move = "correction";
      const check = checkDraft(draft, [record], config);
      if (!draft.slug) { check.reasons.push("No usable slug from the title."); check.ok = false; }
      if (!check.ok) {
        await update({
          status: "rejected", entities: JSON.stringify(normalized.entities), assertion: normalized.assertion,
          numbers: JSON.stringify(normalized.numbers), claimType: normalized.claimType,
          registry: record.registry, recordUrl: record.finalUrl, recordSha256: record.sha256,
          verdict: verdict.status, quote: verdict.quote,
          reason: `Draft blocked by guardrails: ${check.reasons.join(" ")}`.slice(0, 500),
        });
        report.rejected++;
        continue;
      }
      const slug = await uniqueSlug(env, draft.slug);
      const article = {
        slug, title: String(draft.title).slice(0, 240), summary: String(draft.summary).slice(0, 500), date: paramariboDate(now),
        paragraphs: draft.paragraphs?.map((p) => String(p).slice(0, 12000)) || [],
        sources: [...new Map(check.claims.filter((c) => c.primary).map((c) => [c.sourceUrl, { title: `${record.registry} · ${(c.fetchedAt || "").slice(0, 10)}`, url: c.sourceUrl }])).values()],
        updates: [], xCopy: String(draft.xCopy || "").slice(0, 3000), draftXCopy: String(draft.xCopy || "").slice(0, 3000),
        claims: check.claims, limits: String(draft.limits || "").slice(0, 2000), image: null,
        priority: draftPriority(draft, pseudoLead, check.claims),
        pipeline: {
          track: "claim-to-record", queueOnly: true, claimId: claim.id, outlet: claim.outlet, claimUrl: claim.claim_url,
          registry: record.registry, recordUrl: record.finalUrl, recordSha256: record.sha256, verdict: verdict.status,
          draftedAt: stamp(), model: `${env.LLM_PROVIDER}:${env.LLM_MODEL}`,
        },
      };
      const cardWarning = await attachGeneratedCard(env, article);
      const reasons = cardWarning ? [cardWarning] : [];
      await env.DB.prepare("INSERT INTO pipeline_items (slug, lead_id, status, reasons, payload, created_at, updated_at) VALUES (?, ?, 'drafted', ?, ?, ?, ?)")
        .bind(slug, -claim.id, JSON.stringify(reasons), JSON.stringify(article), stamp(), stamp()).run();
      await env.DB.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 0, ?)")
        .bind(slug, JSON.stringify(article)).run();
      await update({
        status: "queued", entities: JSON.stringify(normalized.entities), assertion: normalized.assertion,
        numbers: JSON.stringify(normalized.numbers), claimType: normalized.claimType,
        registry: record.registry, recordUrl: record.finalUrl, recordSha256: record.sha256,
        verdict: verdict.status, quote: verdict.quote, reason: null, draftSlug: slug,
      });
      report.queued++;
    } catch (error) {
      await update({ status: "failed", reason: String(error.message).slice(0, 500) });
      report.failed++;
    }
  }
  return report;
}

const DEFAULT_NEWSROOM_RESOLVE_PER_RUN = 3;

// 3. Linkless newsroom lead resolution: for recent newsroom RSS items (which link to the outlet, not
// a primary document), search primary registries to find and verify the underlying primary source URL.
// Verified primary URLs are stored in leads (with the newsroom article preserved in via as circulating
// claim context); unresolved items are skipped fail-closed.
export async function resolveNewsroomLeads(env, now = Date.now()) {
  await ensureClaimsSchema(env);
  const config = loadConfig(env);
  const limit = Math.max(0, Number(config.cadence.newsroomResolvePerRun ?? DEFAULT_NEWSROOM_RESOLVE_PER_RUN));
  if (!limit) return { checked: 0, resolved: 0 };
  const cutoff = new Date(now - config.cadence.leadMaxAgeHours * 3600_000).toISOString();
  const { results: claims } = await env.DB.prepare(
    "SELECT * FROM claims WHERE status = 'new' AND seen_at >= ? ORDER BY id DESC LIMIT ?",
  ).bind(cutoff, limit).all();
  const report = { checked: 0, resolved: 0, lowStakes: 0, unresolved: 0, activeResolved: 0 };
  // Bounded active API lookups per run (default 5 tips), shared across this run's wire tips.
  const activeLookupBudget = createActiveLookupBudget(config.cadence.activeLookupTipsPerRun ?? undefined);
  for (const claim of claims) {
    report.checked++;
    if (isPrimaryUrl(claim.claim_url, config.primaryDomains)) continue;
    const matched = await matchWireTipToPrimaryRecord(
      { title: claim.claim_text, summary: "", url: claim.claim_url, outlet: claim.outlet, publishedAt: claim.published_at || null },
      config.primaryDomains,
      env,
      () => new Date(now),
      { minStakesScore: config.cadence.minStakesScore, activeLookupBudget },
    ).catch(() => ({ ok: false, code: "unresolved_wire_tip" }));
    if (!matched?.ok || !matched.url || !isPrimaryUrl(matched.url, config.primaryDomains)) {
      if (matched?.code === "low_stakes" || matched?.code === "off_beat_low_value") report.lowStakes++;
      else report.unresolved++;
      continue;
    }
    if (fillerReason({ url: matched.url, title: claim.claim_text })) continue;
    const stored = await storeLead(env, {
      sourceId: "news:" + String(claim.outlet || "rss").toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      kind: "feed",
      url: matched.url,
      title: claim.claim_text,
      summary: matched.excerpt ? matched.excerpt.slice(0, 600) : "",
      publishedAt: claim.published_at || null,
      via: claim.claim_url,
    }, now);
    if (stored) {
      report.resolved++;
      if (matched.provenance?.method === "active_api_search") report.activeResolved++;
    }
  }
  return report;
}

export async function runClaimIntake(env, now = Date.now()) {
  await ensureClaimsSchema(env);
  const report = {
    intake: await intakeClaims(env, now),
    resolvedLeads: llmConfigured(env) ? await resolveNewsroomLeads(env, now) : { checked: 0, resolved: 0, skipped: "no LLM configured" },
    process: await processClaims(env, now),
  };
  await settingsStore(env).set("last_claim_run", JSON.stringify({ at: new Date(now).toISOString(), ...report }));
  return report;
}
