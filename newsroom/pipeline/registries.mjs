import { sha256Hex } from "../lib/seal.mjs";
import { decode, parseFeed } from "./feeds.mjs";

// Declared User-Agent required by SEC EDGAR and used across all primary-record registries.
export const REGISTRY_USER_AGENT = "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)";

export const REGISTRIES = ["lda", "fara", "edgar", "usaspending", "federal_register", "ietf", "congress", "courtlistener", "doj", "whitehouse"];

const TYPE_ROUTES = {
  lobbying: ["lda", "fara"],
  foreign_agent: ["fara", "lda"],
  filing: ["edgar", "lda"],
  deal: ["edgar", "lda"],
  corporate: ["edgar"],
  spending: ["usaspending", "edgar"],
  contract: ["usaspending"],
  money: ["usaspending", "edgar"],
  rule: ["federal_register"],
  regulation: ["federal_register"],
  standard: ["ietf"],
  technical: ["ietf"],
  legislation: ["congress"],
  court: ["courtlistener", "doj"],
  enforcement: ["doj", "courtlistener"],
  executive: ["whitehouse", "federal_register"],
};

const BILL_TYPES = {
  hr: { type: "hr", slug: "house-bill", label: "H.R." },
  s: { type: "s", slug: "senate-bill", label: "S." },
  hjres: { type: "hjres", slug: "house-joint-resolution", label: "H.J.Res." },
  sjres: { type: "sjres", slug: "senate-joint-resolution", label: "S.J.Res." },
  hconres: { type: "hconres", slug: "house-concurrent-resolution", label: "H.Con.Res." },
  sconres: { type: "sconres", slug: "senate-concurrent-resolution", label: "S.Con.Res." },
  hres: { type: "hres", slug: "house-resolution", label: "H.Res." },
  sres: { type: "sres", slug: "senate-resolution", label: "S.Res." },
};

const DEFAULT_CONGRESS = 119;

export function parseBillRef(text) {
  const value = String(text ?? "");
  const match = value.match(/\b(H\.?\s?R\.?|H\.?\s?J\.?\s?Res\.?|S\.?\s?J\.?\s?Res\.?|H\.?\s?Con\.?\s?Res\.?|S\.?\s?Con\.?\s?Res\.?|H\.?\s?Res\.?|S\.?\s?Res\.?|S\.)\s*(\d{1,5})\b/i);
  if (!match) return null;
  const key = match[1].toLowerCase().replace(/[^a-z]/g, "");
  const meta = BILL_TYPES[key];
  if (!meta) return null;
  const congressMatch = value.match(/\b(1\d\d)(?:st|nd|rd|th)\s+congress\b/i);
  const congress = congressMatch ? Number(congressMatch[1]) : DEFAULT_CONGRESS;
  return { congress, ...meta, number: match[2], display: `${meta.label} ${match[2]}` };
}

export function isPdfResponse(url, contentType = "") {
  return /application\/pdf/i.test(contentType) || /\.pdf(?:$|[?#])/i.test(String(url || ""));
}

// Routes a normalized claim or lead to at most `max` (default 2) free primary registries.
export function routeRegistries(normalized = {}, max = 2) {
  const picked = [];
  const add = (name) => { if (REGISTRIES.includes(name) && !picked.includes(name)) picked.push(name); };
  const type = String(normalized.claimType || "").toLowerCase().trim();
  for (const name of TYPE_ROUTES[type] || []) add(name);
  const combined = [normalized.assertion, ...(normalized.entities || [])].join(" ");
  const text = combined.toLowerCase();
  if (parseBillRef(combined)) add("congress");
  if (/\b(?:fara|foreign agent|foreign principal)\b/.test(text)) add("fara");
  if (/\b(?:lobby|lobbying|lobbyist|lda)\b/.test(text)) add("lda");
  if (/\b(?:sec|edgar|10-k|10-q|8-k|s-1|form d|shareholder|investor|filing|fund|stock|merger|deal)\b/.test(text)) add("edgar");
  if (/\b(?:contract|grant|award|federal spending|procurement|usaspending|subcontract)\b/.test(text)) add("usaspending");
  if (/\b(?:federal register|executive order|rulemaking|regulation|final rule|proposed rule|tariff|proclamation)\b/.test(text)) add("federal_register");
  if (/\b(?:rfc\s*\d+|ietf|elliptic curve|cryptograph|nist|tls|signature algorithm|standard)\b/.test(text)) add("ietf");
  if (/\b(?:congress|senate|house of representatives|veto|vetoed|bill passed|floor vote|signed into law)\b/.test(text)) add("congress");
  if (/\b(?:lawsuit|sued|sues|docket|district court|federal judge|federal court|injunction|recap|sdny|dcd|courtlistener)\b/.test(text) || /\bv\.\s+[A-Z]/.test(combined)) add("courtlistener");
  if (/\b(?:doj|justice department|department of justice|prosecutors|sentenced|pleaded guilty|extradited|indicted|indictment|antitrust)\b/.test(text)) add("doj");
  if (/\b(?:white house|executive order|proclamation|presidential|vetoed|signed into law)\b/.test(text)) add("whitehouse");
  return picked.slice(0, max);
}

async function fetchRaw(url, options = {}, now = () => new Date()) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "user-agent": REGISTRY_USER_AGENT,
      accept: "application/json, application/atom+xml, application/rss+xml, application/xml, text/plain, */*",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  const finalUrl = response.url || url;
  const contentType = response.headers.get("content-type") || "";
  if (isPdfResponse(finalUrl, contentType)) {
    return { url, finalUrl, status: response.status, ok: false, pdfOnly: true, contentType,
      fetchedAt: now().toISOString(), sha256: null, bytes: 0, text: "", unavailableReason: "PDF-only record skipped in Phase 1" };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  return {
    url, finalUrl, status: response.status, ok: response.ok, pdfOnly: false, contentType,
    fetchedAt: now().toISOString(), sha256: await sha256Hex(bytes), bytes: bytes.byteLength, text,
  };
}

function primaryEntity(normalized) {
  return (normalized.entities || []).map((e) => String(e || "").trim()).find(Boolean) || "";
}

function parseJsonSafe(text) {
  try { return JSON.parse(String(text || "").replace(/^\uFEFF/, "")); } catch { return null; }
}

// 1. Senate LDA (lda.gov/api/v1/filings/) — free, no key, 15 req/min anonymous.
export async function queryLda(normalized, now = () => new Date()) {
  const entity = primaryEntity(normalized);
  if (!entity) return [];
  const url = `https://lda.gov/api/v1/filings/?client_name=${encodeURIComponent(entity)}&page_size=5`;
  const raw = await fetchRaw(url, {}, now);
  if (raw.pdfOnly) return [{ registry: "lda", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const rows = Array.isArray(data?.results) ? data.results.slice(0, 5) : [];
  if (!rows.length) return [];
  const lines = rows.map((row) => {
    const client = row.client?.name || "unknown client";
    const reg = row.registrant?.name || "unknown registrant";
    const amount = row.income ?? row.expenses ?? "none reported";
    const year = row.filing_year || "";
    const period = row.filing_period_display || row.filing_period || "";
    const issues = (row.lobbying_activities || []).map((a) => a.description || a.general_issue_code_display).filter(Boolean).join("; ");
    return `LDA Filing ${row.filing_uuid || ""}: client ${client}; registrant ${reg}; period ${year} ${period}; amount $${amount}; issues: ${issues}`.trim();
  });
  return [{
    registry: "lda", url, finalUrl: raw.finalUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `Senate LDA filings for ${entity} (total count: ${data.count ?? rows.length}):\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 2. DOJ FARA active registrants (efile.fara.gov/api/v1/Registrants/json/Active).
export async function queryFara(normalized, now = () => new Date()) {
  const entities = (normalized.entities || []).map((e) => String(e || "").trim().toLowerCase()).filter((e) => e.length >= 3);
  if (!entities.length) return [];
  const url = "https://efile.fara.gov/api/v1/Registrants/json/Active";
  const raw = await fetchRaw(url, {}, now);
  if (raw.pdfOnly) return [{ registry: "fara", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const allRows = data?.REGISTRANTS_ACTIVE?.ROW || [];
  const matches = allRows.filter((row) => {
    const name = String(row.Name || "").toLowerCase();
    return entities.some((e) => name.includes(e));
  }).slice(0, 10);
  if (!matches.length) return [];
  const lines = matches.map((row) =>
    `FARA Active Registrant #${row.Registration_Number}: ${row.Name} (registered ${row.Registration_Date}, ${row.City || ""} ${row.State || ""})`.trim(),
  );
  return [{
    registry: "fara", url, finalUrl: raw.finalUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `DOJ FARA active registrants matching query:\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 3. SEC EDGAR full-text search (efts.sec.gov) + optional CIK submissions (data.sec.gov).
export async function queryEdgar(normalized, now = () => new Date()) {
  const entity = primaryEntity(normalized);
  if (!entity) return [];
  const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${entity}"`)}`;
  const raw = await fetchRaw(url, {}, now);
  if (raw.pdfOnly) return [{ registry: "edgar", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const hits = Array.isArray(data?.hits?.hits) ? data.hits.hits.slice(0, 5) : [];
  if (!hits.length) return [];
  const lines = hits.map((hit) => {
    const src = hit._source || {};
    const names = (src.display_names || []).join(", ");
    return `SEC EDGAR ${src.form || src.root_form || "filing"} filed ${src.file_date || "unknown date"}: ${names} (accession ${src.adsh || hit._id || ""})`.trim();
  });
  return [{
    registry: "edgar", url, finalUrl: raw.finalUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `SEC EDGAR search results for "${entity}" (total hits: ${data.hits?.total?.value ?? hits.length}):\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 4. USASpending award search (api.usaspending.gov).
export async function queryUsaspending(normalized, now = () => new Date()) {
  const entity = primaryEntity(normalized);
  if (!entity) return [];
  const url = "https://api.usaspending.gov/api/v2/search/spending_by_award/";
  const body = JSON.stringify({
    filters: { keywords: [entity], award_type_codes: ["A", "B", "C", "D"] },
    fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Start Date"],
    limit: 5,
  });
  const raw = await fetchRaw(url, { method: "POST", headers: { "content-type": "application/json" }, body }, now);
  if (raw.pdfOnly) return [{ registry: "usaspending", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const rows = Array.isArray(data?.results) ? data.results.slice(0, 5) : [];
  if (!rows.length) return [];
  const lines = rows.map((row) =>
    `USASpending Award ${row["Award ID"] || ""}: recipient ${row["Recipient Name"] || "unknown"}; amount $${row["Award Amount"] ?? "0"}; agency ${row["Awarding Agency"] || "unknown"}; start ${row["Start Date"] || "unknown"}`.trim(),
  );
  return [{
    registry: "usaspending", url, finalUrl: raw.finalUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `USASpending federal contract awards for ${entity}:\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 5. Federal Register API (federalregister.gov/api/v1/documents.json).
export async function queryFederalRegister(normalized, now = () => new Date()) {
  const term = primaryEntity(normalized) || String(normalized.assertion || "").slice(0, 80);
  if (!term) return [];
  const url = `https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=${encodeURIComponent(term)}&per_page=5`;
  const raw = await fetchRaw(url, {}, now);
  if (raw.pdfOnly) return [{ registry: "federal_register", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const rows = Array.isArray(data?.results) ? data.results.slice(0, 5) : [];
  if (!rows.length) return [];
  const first = rows[0];
  const recordUrl = first.html_url || raw.finalUrl;
  const lines = rows.map((row) => {
    const agencies = (row.agencies || []).map((a) => a.name).filter(Boolean).join(", ");
    return `Federal Register ${row.document_number || ""} (${row.publication_date || ""}): ${row.title || ""}. Agencies: ${agencies}. ${row.abstract || ""}`.trim();
  });
  return [{
    registry: "federal_register", url, finalUrl: recordUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `Federal Register documents matching "${term}":\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 6. IETF Datatracker API + RFC Editor plain text.
export async function queryIetf(normalized, now = () => new Date()) {
  const combined = [normalized.assertion, ...(normalized.entities || [])].join(" ");
  const rfcMatch = combined.match(/\bRFC\s*(\d{3,5})\b/i);
  if (rfcMatch) {
    const rfcName = `rfc${rfcMatch[1]}`;
    const metaUrl = `https://datatracker.ietf.org/api/v1/doc/document/?name=${rfcName}&format=json`;
    const meta = await fetchRaw(metaUrl, {}, now);
    const txtUrl = `https://www.rfc-editor.org/rfc/${rfcName}.txt`;
    const txt = await fetchRaw(txtUrl, {}, now);
    if (txt.pdfOnly) return [{ registry: "ietf", ...txt }];
    if (txt.ok && txt.text) {
      return [{
        registry: "ietf", url: txtUrl, finalUrl: txt.finalUrl, status: txt.status, ok: true, pdfOnly: false,
        contentType: txt.contentType, fetchedAt: txt.fetchedAt, sha256: txt.sha256, bytes: txt.bytes,
        text: txt.text.slice(0, 20000),
      }];
    }
    if (meta.ok && meta.text) {
      return [{
        registry: "ietf", url: metaUrl, finalUrl: meta.finalUrl, status: meta.status, ok: true, pdfOnly: false,
        contentType: meta.contentType, fetchedAt: meta.fetchedAt, sha256: meta.sha256, bytes: meta.bytes,
        text: meta.text.slice(0, 20000),
      }];
    }
    return [];
  }
  const term = primaryEntity(normalized) || String(normalized.assertion || "").slice(0, 60);
  if (!term) return [];
  const url = `https://datatracker.ietf.org/api/v1/doc/document/?title__icontains=${encodeURIComponent(term)}&format=json&limit=5`;
  const raw = await fetchRaw(url, {}, now);
  if (raw.pdfOnly) return [{ registry: "ietf", ...raw }];
  if (!raw.ok) return [];
  const data = parseJsonSafe(raw.text);
  const objs = Array.isArray(data?.objects) ? data.objects.slice(0, 5) : [];
  if (!objs.length) return [];
  const lines = objs.map((obj) => `IETF ${obj.name || ""}: ${obj.title || ""}. ${obj.abstract || ""}`.trim());
  return [{
    registry: "ietf", url, finalUrl: raw.finalUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: `IETF Datatracker documents matching "${term}":\n${lines.join("\n")}`.slice(0, 20000),
  }];
}

// 7. Congress.gov API (api.congress.gov) — works with DEMO_KEY or optional CONGRESS_API_KEY.
export async function queryCongress(normalized, now = () => new Date(), env = {}) {
  const combined = [normalized.assertion, ...(normalized.entities || [])].join(" ");
  const ref = normalized.billRef || parseBillRef(combined);
  if (!ref) return [];
  const key = env?.CONGRESS_API_KEY || "DEMO_KEY";
  const url = `https://api.congress.gov/v3/bill/${ref.congress}/${ref.type}/${ref.number}?api_key=${encodeURIComponent(key)}&format=json`;
  const raw = await fetchRaw(url, {}, now);
  if (!raw.ok) return [];
  const bill = parseJsonSafe(raw.text)?.bill;
  if (!bill) return [];
  const publicUrl = `https://www.congress.gov/bill/${ref.congress}th-congress/${ref.slug}/${ref.number}`;
  const sponsors = (bill.sponsors || []).map((s) => s.fullName || s.lastName).filter(Boolean).join(", ");
  const action = bill.latestAction ? `Latest action (${bill.latestAction.actionDate || "unknown"}): ${bill.latestAction.text || ""}` : "";
  const text = [
    `${ref.display} (${ref.congress}th Congress): ${bill.title || ""}`.trim(),
    bill.originChamber ? `Origin chamber: ${bill.originChamber}.` : "",
    bill.introducedDate ? `Introduced: ${bill.introducedDate}.` : "",
    sponsors ? `Sponsor: ${sponsors}.` : "",
    action,
  ].filter(Boolean).join(" ").trim();
  return [{
    registry: "congress", url, finalUrl: publicUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: text.slice(0, 20000),
  }];
}

// 8. CourtListener federal dockets & opinions — uses REST v4 API when COURTLISTENER_TOKEN is set,
// otherwise uses the free zero-auth Atom search feed (/feed/search/?type=o&q=...).
export async function queryCourtListener(normalized, now = () => new Date(), env = {}) {
  const query = normalized.caseName || normalized.docketRef || primaryEntity(normalized);
  if (!query) return [];
  if (env?.COURTLISTENER_TOKEN) {
    const url = `https://www.courtlistener.com/api/rest/v4/search/?q=${encodeURIComponent(query)}&type=r`;
    const raw = await fetchRaw(url, { headers: { authorization: `Token ${env.COURTLISTENER_TOKEN}` } }, now);
    if (!raw.ok) return [];
    const hits = Array.isArray(parseJsonSafe(raw.text)?.results) ? parseJsonSafe(raw.text).results.slice(0, 5) : [];
    if (!hits.length) return [];
    const first = hits[0];
    const abs = first.docket_absolute_url || first.absolute_url || "";
    const publicUrl = abs.startsWith("http") ? abs : abs ? `https://www.courtlistener.com${abs}` : raw.finalUrl;
    const lines = hits.map((hit) =>
      `${hit.caseName || hit.case_name || "Docket"} (${hit.court || ""}; Docket ${hit.docketNumber || ""}; filed ${hit.dateFiled || ""}): ${decode(hit.snippet || "")}`.trim(),
    );
    return [{
      registry: "courtlistener", url, finalUrl: publicUrl, status: raw.status, ok: true, pdfOnly: false,
      contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
      text: lines.join("\n").slice(0, 20000),
    }];
  }
  const url = `https://www.courtlistener.com/feed/search/?type=o&q=${encodeURIComponent(query)}`;
  const raw = await fetchRaw(url, {}, now);
  if (!raw.ok) return [];
  const items = parseFeed(raw.text, 5);
  const first = items.find((item) => item.title && item.url);
  if (!first) return [];
  const text = [first.title, first.summary].filter(Boolean).join("\n").trim();
  return [{
    registry: "courtlistener", url, finalUrl: first.url, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: text.slice(0, 20000),
  }];
}

// 9. DOJ Press Releases API (justice.gov/api/v1/press_releases.json) — free, no key.
export async function queryDoj(normalized, now = () => new Date()) {
  const term = primaryEntity(normalized);
  if (!term) return [];
  const url = `https://www.justice.gov/api/v1/press_releases.json?pagesize=5&parameters[title]=${encodeURIComponent(term)}`;
  const raw = await fetchRaw(url, {}, now);
  if (!raw.ok) return [];
  const rows = Array.isArray(parseJsonSafe(raw.text)?.results) ? parseJsonSafe(raw.text).results.slice(0, 5) : [];
  if (!rows.length) return [];
  const first = rows[0];
  const publicUrl = /^https?:\/\//.test(first.url || "") ? first.url : first.url ? `https://www.justice.gov${first.url.startsWith("/") ? "" : "/"}${first.url}` : raw.finalUrl;
  const body = decode(first.body || first.teaser || "");
  const text = [first.title, body].filter(Boolean).join("\n").trim();
  if (!text) return [];
  return [{
    registry: "doj", url, finalUrl: publicUrl, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: text.slice(0, 20000),
  }];
}

// 10. White House RSS search (whitehouse.gov/?s=...&feed=rss2) — free, no key.
export async function queryWhiteHouse(normalized, now = () => new Date()) {
  const term = primaryEntity(normalized);
  if (!term) return [];
  const url = `https://www.whitehouse.gov/?s=${encodeURIComponent(term)}&feed=rss2`;
  const raw = await fetchRaw(url, {}, now);
  if (!raw.ok) return [];
  const items = parseFeed(raw.text, 5);
  const first = items.find((item) => item.title && item.url);
  if (!first) return [];
  const text = [first.title, first.summary].filter(Boolean).join("\n").trim();
  return [{
    registry: "whitehouse", url, finalUrl: first.url, status: raw.status, ok: true, pdfOnly: false,
    contentType: raw.contentType, fetchedAt: raw.fetchedAt, sha256: raw.sha256, bytes: raw.bytes,
    text: text.slice(0, 20000),
  }];
}

const HANDLERS = {
  lda: queryLda,
  fara: queryFara,
  edgar: queryEdgar,
  usaspending: queryUsaspending,
  federal_register: queryFederalRegister,
  ietf: queryIetf,
  congress: queryCongress,
  courtlistener: queryCourtListener,
  doj: queryDoj,
  whitehouse: queryWhiteHouse,
};

export async function fetchRegistryRecords(registries, normalized, now = () => new Date(), env = {}) {
  const results = [];
  for (const name of registries) {
    const fn = HANDLERS[name];
    if (!fn) continue;
    try {
      const records = await fn(normalized, now, env);
      results.push(...records);
    } catch { /* registry timeout or transient failure is treated as no record, never a contradiction */ }
  }
  return results;
}
