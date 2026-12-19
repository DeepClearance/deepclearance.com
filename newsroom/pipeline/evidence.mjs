import { sha256Hex } from "../lib/seal.mjs";
import { decode } from "./feeds.mjs";
import { billRef, CRS_MARKER } from "./editorial.mjs";

// An access interstitial can return HTTP 200 on an allowlisted government domain.
export function isSourceAccessPage(url, text = "") {
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return false; }
  if (host === "unblock.federalregister.gov") return true;
  if (!["federalregister.gov", "www.federalregister.gov", "ecfr.gov", "www.ecfr.gov"].includes(host)) return false;
  const opening = text.slice(0, 1500);
  return /programmatic access to these sites is limited/i.test(opening)
    && /(?:request access|captcha|unblock\.federalregister\.gov)/i.test(opening);
}

// European Commission Press Corner pages are an Angular app: the HTML is a shell whose readable text is
// "Press corner | European Commission -->". The same document is served as JSON by the Press Corner API.
// The page URL stays the source URL; only the fetch goes to the API.
export function pressCornerApiUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.hostname.toLowerCase() !== "ec.europa.eu") return null;
  const match = parsed.pathname.match(/^\/commission\/presscorner\/detail\/([a-z]{2})\/([a-z]+(?:_[a-z]+)*)_(\d+)_(\d+)\/?$/i);
  if (!match) return null;
  const [, language, kind, year, number] = match;
  const reference = kind.toUpperCase() + "/" + year + "/" + number;
  return "https://ec.europa.eu/commission/presscorner/api/documents?reference=" + encodeURIComponent(reference) + "&language=" + language.toLowerCase();
}

const CONGRESS_BILL_SLUGS = {
  "house-bill": "hr", "senate-bill": "s", "house-joint-resolution": "hjres", "senate-joint-resolution": "sjres",
  "house-concurrent-resolution": "hconres", "senate-concurrent-resolution": "sconres",
  "house-resolution": "hres", "senate-resolution": "sres",
};

// Congress.gov HTML bill pages return a Cloudflare JS challenge to programmatic fetches. The official
// api.congress.gov endpoint serves the same bill metadata as JSON (works with DEMO_KEY or CONGRESS_API_KEY).
export function congressApiUrl(url, env = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  if (host !== "www.congress.gov" && host !== "congress.gov") return null;
  const match = parsed.pathname.match(/^\/bill\/(\d+)(?:st|nd|rd|th)-congress\/([a-z-]+)\/(\d+)(?:\/.*)?$/i);
  if (!match) return null;
  const type = CONGRESS_BILL_SLUGS[match[2].toLowerCase()];
  if (!type) return null;
  const key = env?.CONGRESS_API_KEY || "DEMO_KEY";
  return `https://api.congress.gov/v3/bill/${match[1]}/${type}/${match[3]}?api_key=${encodeURIComponent(key)}&format=json`;
}

// CourtListener HTML docket/opinion pages may return a WAF challenge to bots; when COURTLISTENER_TOKEN
// is configured, read the official REST v4 API while keeping the public page URL as the source URL.
export function courtListenerApiUrl(url, env = {}) {
  if (!env?.COURTLISTENER_TOKEN) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  if (host !== "www.courtlistener.com" && host !== "courtlistener.com") return null;
  const docket = parsed.pathname.match(/^\/docket\/(\d+)\//i);
  if (docket) return `https://www.courtlistener.com/api/rest/v4/dockets/${docket[1]}/`;
  const opinion = parsed.pathname.match(/^\/opinion\/(\d+)\//i);
  if (opinion) return `https://www.courtlistener.com/api/rest/v4/clusters/${opinion[1]}/`;
  return null;
}

// GOV.UK pages carry their document type in <meta name="govuk:format">, e.g. "guidance", "form", "news_story".
export function govukFormat(html) {
  const match = String(html ?? "").match(/<meta\s+name="govuk:format"\s+content="([^"]+)"/i);
  return match ? match[1].toLowerCase() : null;
}

// App shells and bot-challenge pages whose readable text is only site furniture or a JS prompt.
export function isAppShell(text) {
  const value = String(text ?? "").trim();
  if (value.length < 20) return true;
  if (/^press corner \| european commission/i.test(value)) return true;
  if (/just a moment\.{0,3}.*enable javascript/i.test(value.slice(0, 400))) return true;
  return false;
}

// The latest Congressional Research Service summary of a bill, as plain text, or "". Bill metadata
// alone (title, sponsor, latest action) cannot say what a bill does; the summary can.
export async function fetchCrsSummary(ref, env = {}) {
  if (!ref) return "";
  const key = env?.CONGRESS_API_KEY || "DEMO_KEY";
  try {
    const response = await get("https://api.congress.gov/v3/bill/" + ref.congress + "/" + ref.type + "/" + ref.number + "/summaries?api_key=" + encodeURIComponent(key) + "&format=json");
    if (!response.ok) return "";
    const summaries = JSON.parse(await response.text())?.summaries || [];
    const latest = summaries.filter((item) => item?.text).sort((a, b) => String(a.updateDate || a.actionDate || "").localeCompare(String(b.updateDate || b.actionDate || ""))).pop();
    return latest ? decode(String(latest.text)).slice(0, 12000) : "";
  } catch { return ""; }
}

function formatCongressBill(raw) {
  let bill = null;
  try { bill = JSON.parse(raw)?.bill || null; } catch { return ""; }
  if (!bill) return "";
  const id = `${bill.type || ""} ${bill.number || ""}`.trim();
  const sponsors = (bill.sponsors || []).map((s) => s.fullName || s.lastName).filter(Boolean).join(", ");
  const action = bill.latestAction ? `Latest action (${bill.latestAction.actionDate || "unknown date"}): ${bill.latestAction.text || ""}` : "";
  const parts = [
    `${id} (${bill.congress || ""}th Congress): ${bill.title || ""}`.trim(),
    bill.originChamber ? `Origin chamber: ${bill.originChamber}.` : "",
    bill.introducedDate ? `Introduced: ${bill.introducedDate}.` : "",
    sponsors ? `Sponsor: ${sponsors}.` : "",
    bill.policyArea?.name ? `Policy area: ${bill.policyArea.name}.` : "",
    action,
  ];
  return parts.filter(Boolean).join(" ").trim();
}

function formatCourtListenerRecord(raw) {
  let data = null;
  try { data = JSON.parse(raw); } catch { return ""; }
  if (!data || typeof data !== "object") return "";
  const parts = [
    data.case_name_full || data.case_name || "",
    data.docket_number ? `Docket No. ${data.docket_number}.` : "",
    data.court ? `Court: ${data.court}.` : "",
    data.date_filed ? `Filed: ${data.date_filed}.` : "",
    data.date_terminated ? `Terminated: ${data.date_terminated}.` : "",
    data.nature_of_suit ? `Nature of suit: ${data.nature_of_suit}.` : "",
    data.cause ? `Cause: ${data.cause}.` : "",
    data.syllabus ? decode(String(data.syllabus)) : "",
    data.headnotes ? decode(String(data.headnotes)) : "",
  ];
  return parts.filter(Boolean).join(" ").trim();
}

const get = (url, headers = {}) => fetch(url, {
  headers: { "user-agent": "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)", ...headers },
  signal: AbortSignal.timeout(20000),
});

// Fetches a primary source and records what was fetched: final URL, HTTP status, time, SHA-256 of the
// exact bytes, content type, and readable text for drafting and quote checks.
export async function fetchEvidence(url, now = () => new Date(), env = {}) {
  const ecApi = pressCornerApiUrl(url);
  const congressApi = ecApi ? null : congressApiUrl(url, env);
  const clApi = ecApi || congressApi ? null : courtListenerApiUrl(url, env);
  const apiUrl = ecApi || congressApi || clApi;
  const headers = clApi && env?.COURTLISTENER_TOKEN ? { authorization: `Token ${env.COURTLISTENER_TOKEN}` } : {};
  const response = await get(apiUrl || url, headers);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type") || "";
  const raw = new TextDecoder().decode(bytes);
  let text = /html|xml|text|json/.test(type) ? decode(raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : "";
  let unavailableReason = null;
  if (ecApi) {
    let document = null;
    try { document = JSON.parse(raw)?.docuLanguageResource || null; } catch { /* empty or not JSON */ }
    const body = document?.htmlContent ? decode(String(document.htmlContent)) : "";
    text = body ? [document.title, document.subtitle !== document.title ? document.subtitle : "", body].filter(Boolean).join(" ") : "";
    if (!text) unavailableReason = "European Commission press release has no readable text";
  } else if (congressApi) {
    text = response.ok ? formatCongressBill(raw) : "";
    if (response.ok && !text) unavailableReason = "Congress.gov bill record has no readable text";
    if (text) {
      const crs = await fetchCrsSummary(billRef(url), env);
      if (crs) text += " " + CRS_MARKER + ": " + crs;
    }
  } else if (clApi) {
    text = response.ok ? formatCourtListenerRecord(raw) : "";
    if (response.ok && !text) unavailableReason = "CourtListener record has no readable text";
  }
  // A govinfo bill details page lists only metadata and file links. Add the bill's CRS summary when
  // there is one, so the draft can say what the bill does.
  const govinfoBill = !apiUrl && billRef(url);
  if (govinfoBill && response.ok && text) {
    const crs = await fetchCrsSummary(govinfoBill, env);
    if (crs) text += " " + CRS_MARKER + ": " + crs;
  }
  // The recorded URL is the public page, not the API used to read it.
  const finalUrl = apiUrl ? url : (response.url || url);
  if (isSourceAccessPage(finalUrl, text)) unavailableReason = "source returned an access page, not the requested document";
  else if (!unavailableReason && response.ok && isAppShell(text)) {
    unavailableReason = "source page has no readable content (app shell or empty page)";
  }
  const onGovuk = /^https:\/\/(www\.)?gov\.uk\//.test(finalUrl);
  const format = onGovuk ? govukFormat(raw) : null;
  const firstPublished = onGovuk ? (raw.match(/<meta\s+name="govuk:first-published-at"\s+content="([^"]+)"/i)?.[1] || null) : null;
  return {
    url, finalUrl, status: response.status, ok: response.ok && !unavailableReason, contentType: type,
    fetchedAt: now().toISOString(), sha256: await sha256Hex(bytes), bytes: bytes.byteLength,
    text: unavailableReason ? "" : text.slice(0, 60000),
    ...(format ? { govukFormat: format } : {}),
    ...(firstPublished ? { govukFirstPublishedAt: firstPublished } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export function normalizeForQuote(text) {
  return String(text).toLowerCase().normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}%$.,'" ]/gu, " ").replace(/\s+/g, " ").trim();
}
