import { sha256Hex } from "../lib/seal.mjs";

// Declared User-Agent required by SEC EDGAR and used across all primary-record registries.
export const REGISTRY_USER_AGENT = "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)";

export const REGISTRIES = ["lda", "fara", "edgar", "usaspending", "federal_register", "ietf"];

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
};

export function isPdfResponse(url, contentType = "") {
  return /application\/pdf/i.test(contentType) || /\.pdf(?:$|[?#])/i.test(String(url || ""));
}

// Routes a normalized claim to at most two free, no-key primary registries.
export function routeRegistries(normalized = {}) {
  const picked = [];
  const add = (name) => { if (REGISTRIES.includes(name) && !picked.includes(name)) picked.push(name); };
  const type = String(normalized.claimType || "").toLowerCase().trim();
  for (const name of TYPE_ROUTES[type] || []) add(name);
  const text = [normalized.assertion, ...(normalized.entities || [])].join(" ").toLowerCase();
  if (/\b(?:fara|foreign agent|foreign principal)\b/.test(text)) add("fara");
  if (/\b(?:lobby|lobbying|lobbyist|lda)\b/.test(text)) add("lda");
  if (/\b(?:sec|edgar|10-k|10-q|8-k|s-1|form d|shareholder|investor|filing|fund|stock|merger|deal)\b/.test(text)) add("edgar");
  if (/\b(?:contract|grant|award|federal spending|procurement|usaspending|subcontract)\b/.test(text)) add("usaspending");
  if (/\b(?:federal register|executive order|rulemaking|regulation|final rule|proposed rule|tariff|proclamation)\b/.test(text)) add("federal_register");
  if (/\b(?:rfc\s*\d+|ietf|elliptic curve|cryptograph|nist|tls|signature algorithm|standard)\b/.test(text)) add("ietf");
  return picked.slice(0, 2);
}

async function fetchRaw(url, options = {}, now = () => new Date()) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "user-agent": REGISTRY_USER_AGENT,
      accept: "application/json, text/plain, */*",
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

const HANDLERS = {
  lda: queryLda,
  fara: queryFara,
  edgar: queryEdgar,
  usaspending: queryUsaspending,
  federal_register: queryFederalRegister,
  ietf: queryIetf,
};

export async function fetchRegistryRecords(registries, normalized, now = () => new Date()) {
  const results = [];
  for (const name of registries) {
    const fn = HANDLERS[name];
    if (!fn) continue;
    try {
      const records = await fn(normalized, now);
      results.push(...records);
    } catch { /* registry timeout or transient failure is treated as no record, never a contradiction */ }
  }
  return results;
}
