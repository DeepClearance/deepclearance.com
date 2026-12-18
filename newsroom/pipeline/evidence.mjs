import { sha256Hex } from "../lib/seal.mjs";
import { decode } from "./feeds.mjs";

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

// GOV.UK pages carry their document type in <meta name="govuk:format">, e.g. "guidance", "form", "news_story".
export function govukFormat(html) {
  const match = String(html ?? "").match(/<meta\s+name="govuk:format"\s+content="([^"]+)"/i);
  return match ? match[1].toLowerCase() : null;
}

// App shells whose readable text is only the site name. The Press Corner shell yields 38 characters,
// so a length floor alone would also drop short real pages.
export function isAppShell(text) {
  const value = String(text ?? "").trim();
  return value.length < 20 || /^press corner \| european commission/i.test(value);
}

const get = (url) => fetch(url, {
  headers: { "user-agent": "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)" },
  signal: AbortSignal.timeout(20000),
});

// Fetches a primary source and records what was fetched: final URL, HTTP status, time, SHA-256 of the
// exact bytes, content type, and readable text for drafting and quote checks.
export async function fetchEvidence(url, now = () => new Date()) {
  const apiUrl = pressCornerApiUrl(url);
  const response = await get(apiUrl || url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type") || "";
  const raw = new TextDecoder().decode(bytes);
  let text = /html|xml|text|json/.test(type) ? decode(raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : "";
  let unavailableReason = null;
  if (apiUrl) {
    let document = null;
    try { document = JSON.parse(raw)?.docuLanguageResource || null; } catch { /* empty or not JSON */ }
    const body = document?.htmlContent ? decode(String(document.htmlContent)) : "";
    text = body ? [document.title, document.subtitle !== document.title ? document.subtitle : "", body].filter(Boolean).join(" ") : "";
    if (!text) unavailableReason = "European Commission press release has no readable text";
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
