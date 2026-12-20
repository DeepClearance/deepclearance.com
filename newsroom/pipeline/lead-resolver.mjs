import { isPrimaryUrl } from "./config.mjs";
import { DEFAULT_STAKES_THRESHOLD, editorialReason, scoreStakes } from "./editorial.mjs";
import { activePrimaryLookup } from "./active-lookup.mjs";
import { fetchEvidence, isAppShell } from "./evidence.mjs";
import { fetchRegistryRecords, parseBillRef, routeRegistries } from "./registries.mjs";

const GENERIC_ENTITIES = new Set([
  "just in", "breaking", "update", "report", "news", "alert", "today", "yesterday", "tomorrow",
  "the", "this", "that", "these", "those", "here", "there", "new", "more", "why", "how", "what",
  "united states", "us", "u.s.", "usa", "america", "american", "government", "federal", "officials",
  "congress", "senate", "house", "white house", "president", "administration", "agency", "agencies",
  "doj", "sec", "ftc", "cftc", "occ", "cfpb", "fed", "ofac", "fbi", "irs", "treasury",
  "justice department", "department of justice", "securities and exchange commission",
  "federal reserve", "federal trade commission", "supreme court", "district court",
]);

const NOISE_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "over", "after", "about", "under",
  "says", "said", "will", "has", "have", "are", "was", "were", "not", "but", "new", "more", "than",
  "just", "breaking", "alert", "update", "report", "today", "court", "federal", "bill", "act",
  "united", "states", "department", "commission", "office", "agency", "board", "committee",
]);

const KNOWN_AGENCIES = [
  [/\b(?:SEC|Securities and Exchange Commission)\b/, "SEC"],
  [/\b(?:DOJ|Justice Department|Department of Justice)\b/i, "DOJ"],
  [/\b(?:FTC|Federal Trade Commission)\b/, "FTC"],
  [/\b(?:CFTC|Commodity Futures Trading Commission)\b/, "CFTC"],
  [/\b(?:Treasury|OFAC)\b/, "Treasury"],
  [/\b(?:White House)\b/i, "White House"],
  [/\b(?:Federal Reserve|the Fed)\b/, "Federal Reserve"],
];

function cleanText(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/^(?:JUST IN|BREAKING|ALERT|UPDATE)\s*[:\-–—]+\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractLeadSignals(rawText) {
  const assertion = cleanText(rawText);
  const billRef = parseBillRef(assertion);
  const docketMatch = assertion.match(/\b(?:\d:)?\d{2}-(?:cv|cr|mc|bk|mj|po)-\d{2,6}\b/i)
    || assertion.match(/\b(?:Docket|Case)\s+No\.?\s*([A-Z0-9:-]{4,24})\b/i);
  const docketRef = docketMatch ? (docketMatch[1] || docketMatch[0]).trim() : null;

  const caseMatch = assertion.match(/\b([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,4})\s+v\.\s+([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z][A-Za-z0-9&.'-]*){0,4})\b/);
  const caseName = caseMatch ? `${caseMatch[1].trim()} v. ${caseMatch[2].trim()}` : null;

  const entities = [];
  const addEntity = (value) => {
    const cleaned = String(value || "").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.]+$/g, "").trim();
    if (cleaned.length < 3) return;
    if (!entities.some((e) => e.toLowerCase() === cleaned.toLowerCase())) entities.push(cleaned);
  };

  if (caseName) {
    addEntity(caseMatch[1]);
    addEntity(caseMatch[2]);
  }

  // Multi-word capitalized proper-noun phrases (companies, officials, laws, programs).
  for (const match of assertion.matchAll(/\b([A-Z][A-Za-z0-9&'-]*(?:\s+(?:of|the|and|for|&)?\s*[A-Z][A-Za-z0-9&'-]*){1,4})\b/g)) {
    const phrase = match[1].trim();
    if (!GENERIC_ENTITIES.has(phrase.toLowerCase())) addEntity(phrase);
  }

  // Single capitalized proper nouns not at the very start of the sentence (e.g. "fined Coinbase", "sued OpenAI").
  for (const match of assertion.matchAll(/(?<=\s)([A-Z][a-z][A-Za-z0-9&'-]{2,}|[A-Z]{2,}[a-z][A-Za-z0-9]+)\b/g)) {
    const word = match[1].trim();
    if (!GENERIC_ENTITIES.has(word.toLowerCase()) && !NOISE_WORDS.has(word.toLowerCase())) addEntity(word);
  }

  // Put specific (non-generic) entities ahead of generic agency names so registry queries search the subject first.
  const specific = entities.filter((e) => !GENERIC_ENTITIES.has(e.toLowerCase()));
  const ordered = [...specific];
  for (const [pattern, label] of KNOWN_AGENCIES) {
    if (pattern.test(assertion) && !ordered.some((e) => e.toLowerCase() === label.toLowerCase())) ordered.push(label);
  }

  const lower = assertion.toLowerCase();
  let claimType = "other";
  if (billRef) claimType = "legislation";
  else if (caseName || docketRef || /\b(?:lawsuit|sued|sues|district court|federal judge|injunction|docket|recap)\b/.test(lower)) claimType = "court";
  else if (/\b(?:doj|justice department|department of justice|sentenced|pleaded guilty|extradited|indicted|indictment)\b/.test(lower)) claimType = "enforcement";
  else if (/\b(?:executive order|proclamation|vetoed|signed into law|white house)\b/.test(lower)) claimType = "executive";
  else if (/\b(?:federal register|final rule|proposed rule|rulemaking|tariff)\b/.test(lower)) claimType = "rule";
  else if (/\b(?:sec|edgar|10-k|10-q|8-k|s-1|form d|merger|acquisition)\b/.test(lower)) claimType = "filing";
  else if (/\b(?:contract|grant|award|procurement|usaspending)\b/.test(lower)) claimType = "contract";
  else if (/\b(?:fara|foreign agent|foreign principal)\b/.test(lower)) claimType = "foreign_agent";
  else if (/\b(?:lobby|lobbying|lobbyist|lda)\b/.test(lower)) claimType = "lobbying";
  else if (/\b(?:rfc\s*\d+|ietf)\b/.test(lower)) claimType = "standard";

  return { billRef, docketRef, caseName, entities: ordered.slice(0, 6), assertion, claimType };
}

function significantTokens(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)
    .filter((token) => token.length >= 4 && !NOISE_WORDS.has(token));
}

// Fail-closed check: the resolved primary document must actually refer to the lead's bill, docket,
// case party, or specific entity — never an unrelated record from the same agency.
export function recordMatchesSignals(record, signals) {
  if (!record?.ok || record.pdfOnly || !record.text || isAppShell(record.text)) return false;
  const haystack = `${record.finalUrl || ""} ${record.text}`.toLowerCase();

  if (signals.billRef) {
    const num = signals.billRef.number;
    const typePattern = new RegExp(`(?:\\b${signals.billRef.type}\\b|${signals.billRef.slug}|\\b${signals.billRef.label.replace(/\./g, "\\.?")})`, "i");
    return new RegExp(`\\b${num}\\b`).test(haystack) && typePattern.test(haystack);
  }
  if (signals.docketRef) {
    return haystack.includes(signals.docketRef.toLowerCase());
  }
  if (signals.caseName) {
    const parties = signals.caseName.split(/\s+v\.\s+/i)
      .map((p) => p.trim())
      .filter((p) => !GENERIC_ENTITIES.has(p.toLowerCase()));
    const tokens = parties.flatMap(significantTokens);
    return tokens.length > 0 && tokens.some((token) => haystack.includes(token));
  }

  const specific = (signals.entities || []).filter((e) => !GENERIC_ENTITIES.has(e.toLowerCase()));
  const checkList = specific.length ? specific : (signals.entities || []);
  for (const entity of checkList) {
    const lower = entity.toLowerCase();
    if (lower.length >= 3 && haystack.includes(lower)) return true;
    const tokens = significantTokens(entity);
    if (tokens.length >= 2 && tokens.filter((t) => haystack.includes(t)).length >= Math.min(2, tokens.length)) return true;
  }
  return false;
}

// Finds and verifies an underlying primary-source URL for a breaking post or newsroom item that
// carries no primary-source link. Fail-closed: returns null when no verified primary source is found.
export async function resolvePrimarySource(candidate, primaryDomains, env = {}, now = () => new Date()) {
  const rawText = [candidate?.title, candidate?.summary].filter(Boolean).join(" ");
  const signals = extractLeadSignals(rawText);
  const hasSubject = Boolean(signals.billRef || signals.docketRef || signals.caseName
    || signals.entities.some((e) => !GENERIC_ENTITIES.has(e.toLowerCase())));
  if (!hasSubject) return null;

  const registries = routeRegistries(signals, 2);
  if (!registries.length) return null;

  const records = await fetchRegistryRecords(registries, signals, now, env);
  for (const record of records) {
    if (!record?.finalUrl || !isPrimaryUrl(record.finalUrl, primaryDomains)) continue;
    if (!recordMatchesSignals(record, signals)) continue;

    // If the record's public URL differs from the API URL we queried, verify the public URL itself
    // is fetchable (HTTP 200, non-SPA-shell, matching text) so drafting will succeed cleanly.
    if (record.finalUrl !== record.url) {
      try {
        const verified = await fetchEvidence(record.finalUrl, now, env);
        if (!verified.ok || !verified.text || !isPrimaryUrl(verified.finalUrl, primaryDomains)) continue;
        if (!recordMatchesSignals({ ...record, finalUrl: verified.finalUrl, text: verified.text }, signals)) continue;
        return { url: verified.finalUrl, registry: record.registry, fetchedAt: verified.fetchedAt, excerpt: verified.text.slice(0, 1200), signals };
      } catch {
        continue;
      }
    }
    return { url: record.finalUrl, registry: record.registry, fetchedAt: record.fetchedAt, excerpt: String(record.text || "").slice(0, 1200), signals };
  }
  return null;
}

// Extracts any explicit primary-domain URLs embedded in a wire tip or summary.
export function extractPrimaryUrls(text, primaryDomains = []) {
  const urls = [];
  for (const match of String(text ?? "").matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) {
    const candidate = match[0].replace(/[.,;:!?]+$/, "");
    if (isPrimaryUrl(candidate, primaryDomains) && !urls.includes(candidate)) urls.push(candidate);
  }
  return urls;
}

// Fail-closed wire-tip primary-document matcher (Josh, 2026-12-20):
// Wire/major-outlet feeds are tip-only. Every tip must:
//   1) Pass the editorial beat gate and stakes scorer before chasing registries.
//   2) Resolve to a verified primary document under primaryDomains (either an explicit primary URL
//      linked in the tip or a high-confidence registry match) with substantive, entity-matching text.
//   3) Fail closed (unresolved_wire_tip) whenever no verified primary record is attached.
export async function matchWireTipToPrimaryRecord(tip, primaryDomains, env = {}, now = () => new Date(), options = {}) {
  const title = String(tip?.title || tip?.claim_text || "").trim();
  const summary = String(tip?.summary || "").trim();
  const tipUrl = String(tip?.url || tip?.claim_url || "").trim();
  const outlet = String(tip?.outlet || "").trim();
  const threshold = Number(options.minStakesScore ?? DEFAULT_STAKES_THRESHOLD);

  const editorial = editorialReason({ sourceId: "wire-tip", url: tipUrl, title, summary, requireBeat: false });
  if (editorial) {
    return { ok: false, code: editorial.code, reason: editorial.reason, stakes: null, url: null };
  }

  const stakes = scoreStakes({ sourceId: "wire-tip", url: tipUrl, title, summary, kind: "wire_tip" }, { threshold });
  if (!stakes.pass) {
    return { ok: false, code: "low_stakes", reason: stakes.reason, stakes, url: null };
  }

  const rawText = [title, summary].filter(Boolean).join(" ");
  const signals = extractLeadSignals(rawText);

  // 1. Check any explicit primary-domain URL linked in the wire tip first.
  const embedded = extractPrimaryUrls([tipUrl, title, summary].filter(Boolean).join(" "), primaryDomains);
  for (const primaryCandidate of embedded) {
    try {
      const verified = await fetchEvidence(primaryCandidate, now, env);
      if (!verified.ok || !verified.text || verified.text.length < 80 || !isPrimaryUrl(verified.finalUrl, primaryDomains)) continue;
      if (signals.entities.length || signals.billRef || signals.docketRef || signals.caseName) {
        if (!recordMatchesSignals({ ok: true, pdfOnly: false, finalUrl: verified.finalUrl, text: verified.text }, signals)) continue;
      }
      return {
        ok: true,
        url: verified.finalUrl,
        registry: "direct_primary_link",
        fetchedAt: verified.fetchedAt,
        excerpt: verified.text.slice(0, 1200),
        signals,
        stakes,
        outlet,
      };
    } catch {
      continue;
    }
  }

  // 2. Fall back to primary-record registries (Federal Register, CourtListener, DOJ, Congress, SEC, USASpending, FARA, White House).
  const resolved = await resolvePrimarySource({ title, summary }, primaryDomains, env, now).catch(() => null);
  // A registry search-API endpoint (e.g. USASpending spending_by_award) lists awards; it is not one
  // specific record a reader can open. Treat it as unresolved so the active lookup can attach the
  // specific public award page, or fail closed.
  const searchEndpoint = resolved?.url ? isRegistrySearchEndpoint(resolved.url) : false;
  if (resolved?.url && !searchEndpoint && isPrimaryUrl(resolved.url, primaryDomains) && String(resolved.excerpt || "").trim().length >= 40) {
    return {
      ok: true,
      url: resolved.url,
      registry: resolved.registry,
      fetchedAt: resolved.fetchedAt,
      excerpt: resolved.excerpt,
      signals: resolved.signals || signals,
      stakes,
      outlet,
    };
  }

  // 3. NEW (additive): active primary-source API lookup. Runs only when (1) and (2) found nothing and
  //    the tip already passed beat + stakes. Attaches a record only when it is a verified HTTP 200
  //    non-PDF primary document with entity/topic and date overlap.
  const active = await activePrimaryLookup(
    { title, summary, url: tipUrl, publishedAt: tip?.publishedAt || tip?.published_at || null },
    signals, primaryDomains, env, now,
    { budget: options.activeLookupBudget, fetchImpl: options.fetchImpl, maxQueries: options.maxActiveQueries },
  ).catch(() => ({ ok: false, reason: "active lookup error", attempts: [] }));
  if (active?.ok && active.url && isPrimaryUrl(active.url, primaryDomains) && String(active.excerpt || "").trim().length >= 40) {
    return {
      ok: true,
      url: active.url,
      registry: active.api,
      fetchedAt: active.fetchedAt,
      excerpt: active.excerpt,
      signals,
      stakes,
      outlet,
      provenance: {
        method: "active_api_search",
        api: active.api,
        matched: active.matched,
        wireTipTitle: title,
        wireTipUrl: tipUrl,
        outlet,
      },
    };
  }

  // 4. Hard fail-closed: never allow a wire-only claim without a verified primary record.
  return {
    ok: false,
    code: "unresolved_wire_tip",
    reason: "no verified primary record matched wire tip",
    stakes,
    url: null,
    activeLookup: active?.attempts || [],
  };
}

// Registry query endpoints that return result lists rather than a single public record.
export function isRegistrySearchEndpoint(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "api.usaspending.gov" && /^\/api\/v2\/search\//.test(u.pathname)) return true;
    if (u.hostname === "efts.sec.gov" && u.pathname.startsWith("/LATEST/search-index")) return true;
    if (/\/api\//.test(u.pathname) && /\/(documents|press_releases)\.json$/.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}
