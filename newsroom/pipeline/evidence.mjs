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

// Fetches a primary source and records what was fetched: final URL, HTTP status, time, SHA-256 of the
// exact bytes, content type, and readable text for drafting and quote checks.
export async function fetchEvidence(url, now = () => new Date()) {
  const response = await fetch(url, {
    headers: { "user-agent": "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)" },
    signal: AbortSignal.timeout(20000),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type") || "";
  const text = /html|xml|text|json/.test(type) ? decode(new TextDecoder().decode(bytes).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : "";
  const finalUrl = response.url || url;
  const accessPage = isSourceAccessPage(finalUrl, text);
  return {
    url, finalUrl, status: response.status, ok: response.ok && !accessPage, contentType: type,
    fetchedAt: now().toISOString(), sha256: await sha256Hex(bytes), bytes: bytes.byteLength,
    text: accessPage ? "" : text.slice(0, 60000),
    ...(accessPage ? { unavailableReason: "source returned an access page, not the requested document" } : {}),
  };
}

export function normalizeForQuote(text) {
  return String(text).toLowerCase().normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}%$.,'" ]/gu, " ").replace(/\s+/g, " ").trim();
}
