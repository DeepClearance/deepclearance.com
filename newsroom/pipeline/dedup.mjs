import { sha256Hex } from "../lib/seal.mjs";

const tracking = /^(utm_|fbclid|gclid|mc_|ref$|ref_src$|s$|t$)/i;

// The URL to fetch: tracking parameters and fragment removed, host kept as published.
export function cleanUrl(url) {
  const parsed = new URL(url);
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) if (tracking.test(key)) parsed.searchParams.delete(key);
  parsed.searchParams.sort();
  return parsed.toString();
}

// The dedup key: also lowercases the host, drops "www." and trailing slashes.
export function canonicalUrl(url) {
  const parsed = new URL(cleanUrl(url));
  parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

export function titleWords(title) {
  return new Set(String(title).toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)
    .filter((word) => word.length > 2));
}

export function similarity(a, b) {
  const [x, y] = [titleWords(a), titleWords(b)];
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared);
}

// Returns the stored lead, or null when the URL or a near-identical title was already seen in 48 hours.
export async function storeLead(env, lead, now) {
  const url = cleanUrl(lead.url);
  const urlHash = await sha256Hex(canonicalUrl(lead.url));
  const recent = await env.DB.prepare("SELECT title, url FROM leads WHERE seen_at >= ? ORDER BY id DESC LIMIT 300")
    .bind(new Date(now - 48 * 3600_000).toISOString()).all();
  if (recent.results.some((row) => similarity(row.title, lead.title) >= 0.8)) return null;
  // The same page reached by http and https, with or without "www.", an index page or an AMP copy.
  const key = urlKey(lead.url);
  if (recent.results.some((row) => urlKey(row.url) === key)) return null;
  // A later part of a series already seen in the window (DSA 03.OME Part 1, then Part 2).
  const series = seriesKey(lead.title);
  if (series && recent.results.some((row) => seriesKey(row.title) === series)) return null;
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO leads (source_id, kind, url, url_hash, title, summary, published_at, seen_at, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(lead.sourceId, lead.kind, url, urlHash, lead.title.slice(0, 500), (lead.summary || "").slice(0, 1000),
    lead.publishedAt, new Date(now).toISOString(), lead.via || null).run();
  return result.meta.changes ? { ...lead, url, id: result.meta.last_row_id } : null;
}

// ---- Story-level dedupe and near-duplicate cooldown -------------------------------------------
// Lead intake only compares feed titles and exact URL hashes. Duplicates got through because the
// model's headline differs from the feed title (two GOV.UK pages both titled "Detailed guidance,
// regulations and rules"), because one joint statement is published by two agencies under different
// URLs and headlines (FTC and DOJ on reverse acquihires), and because parts of one series carry
// different subtitles (DSA 03.OME Part 1 and Part 2). These checks compare the drafted headline,
// the resolved source URL and the series key against stories already drafted or published.

export const LOOKBACK_HOURS = 48;
export const MIN_CORPUS = 50;

const STOP = new Set(("a an the and or of to in on for with from by at as is are was were be been has have had that this its it " +
  "into over after about says said will not but his her their who new more than issue issues issued joint statement statements " +
  "release releases press announces announced report reports department").split(" "));

const stem = (word) => word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

// Content tokens of a headline: lowercase, punctuation split, stop words dropped, simple plural stem.
export function storyTokens(title) {
  return new Set(String(title ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));
}

// Same page key: the canonical URL without scheme or default port, index pages and AMP copies folded,
// so http and https copies of one page match.
export function urlKey(url) {
  try {
    const parsed = new URL(canonicalUrl(url));
    const host = parsed.hostname.replace(/^(?:m|mobile|amp)\./, "");
    let path = decodeURIComponent(parsed.pathname).replace(/\/(?:index|default)\.(?:html?|php|aspx?)$/i, "").replace(/\/amp$/i, "").replace(/\.amp$/i, "");
    if (path.length > 1) path = path.replace(/\/+$/, "");
    for (const key of [...parsed.searchParams.keys()]) if (/^(?:amp|output|print)$/i.test(key)) parsed.searchParams.delete(key);
    return (host + (path === "/" ? "" : path) + (parsed.search || "")).toLowerCase();
  } catch { return String(url ?? "").toLowerCase(); }
}

const PART = /\b(?:part|pt|volume|vol|chapter)\.?\s*(\d+|[ivx]+)\b/i;
const SERIES_CODE = /\b([a-z]{2,}\s*\d{1,4}(?:\s+[a-z]{2,6})?)\b/i;

// "DSA 03.OME Part 2: ..." -> "dsa 03 ome". A part marker without a document code uses the other
// content words of the title.
export function seriesKey(title) {
  const t = String(title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!PART.test(t)) return null;
  const code = t.match(SERIES_CODE);
  if (code) return code[1].replace(/\s+/g, " ");
  const rest = [...storyTokens(t.replace(PART, " "))].filter((w) => !/^(?:part|volume|chapter)$/.test(w)).sort();
  return rest.length >= 2 ? rest.slice(0, 4).join(" ") : null;
}

const withoutParts = (title) => String(title ?? "").replace(new RegExp(PART.source, "gi"), " ");

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}

// How often each headline token appears across this newsroom's stored leads and drafts.
export function documentFrequency(titles) {
  const df = new Map();
  for (const title of titles) for (const t of storyTokens(title)) df.set(t, (df.get(t) ?? 0) + 1);
  return { df, n: titles.length };
}

// Offense categories recur across unrelated cases (two different child-abuse sentences are two
// stories), so they never count as distinctive shared terms.
const OFFENSE_TERMS = new Set(("treasury authority government ministry commission department agency office committee council review reviews performance annual update " +
  "sexual abuse material pornography pornographic exploitation child children murder manslaughter " +
  "fraud fraudulent trafficking smuggling smuggle alien laundering launder conspiracy drug drugs fentanyl cocaine methamphetamine " +
  "terrorism terrorist robbery assault firearm weapon kidnapping bribery embezzlement theft stolen tax evasion extortion sextortion " +
  "ransomware cyberattack hacker hacking").split(" "));

const isRare = (token, freq) => token.length >= 5 && !/^\d+$/.test(token)
  && (freq.df.get(token) ?? 0) <= Math.max(2, Math.round(freq.n * 0.015));

// Numbers are kept here ("document 1" and "document 2" are different headlines).
const headlineKey = (title) => String(title ?? "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).sort().join(" ");

// Why two stories are the same or near-duplicates, or null.
// Each story: { title, leadTitle?, url? }.
export function nearDuplicateReason(a, b, freq = { df: new Map(), n: 0 }) {
  if (a.url && b.url && urlKey(a.url) === urlKey(b.url)) return "same source URL";
  const titlesA = [...new Set([a.title, a.leadTitle].filter(Boolean))];
  const titlesB = [...new Set([b.title, b.leadTitle].filter(Boolean))];
  // Different bill or docket numbers (H.R. 1520 and H.R. 4624) are different items, unless both are
  // parts of one numbered series.
  const ids = (titles) => new Set(titles.flatMap((t) => String(t).match(/\b\d+\b/g) ?? []));
  const [idsA, idsB] = [ids(titlesA), ids(titlesB)];
  const differentIds = idsA.size && idsB.size && ![...idsA].some((n) => idsB.has(n))
    && !titlesA.some((t) => seriesKey(t)) && !titlesB.some((t) => seriesKey(t));
  for (const x of titlesA) for (const y of titlesB) {
    if (headlineKey(x) && headlineKey(x) === headlineKey(y)) return "same headline";
    // Numbers count here, unlike similarity(): "document 1" and "document 2" are different headlines.
    if (jaccard(new Set(headlineKey(x).split(" ")), new Set(headlineKey(y).split(" "))) >= 0.8) return "near-identical headline";
  }
  for (const x of titlesA) for (const y of titlesB) {
    const sx = seriesKey(x), sy = seriesKey(y);
    if (sx && sx === sy) return "same multi-part series (" + sx + ")";
    if ((PART.test(x) || PART.test(y)) && jaccard(storyTokens(withoutParts(x)), storyTokens(withoutParts(y))) >= 0.6) return "same multi-part series";
  }
  // With a small history every word looks rare, so this rule waits for a real corpus.
  if (freq.n < MIN_CORPUS) return null;
  if (differentIds) return null;
  for (const x of titlesA) for (const y of titlesB) {
    const ty = storyTokens(y);
    const shared = [...storyTokens(x)].filter((t) => ty.has(t) && !OFFENSE_TERMS.has(t));
    const rare = shared.filter((t) => isRare(t, freq));
    // Second route: two shared words of 7+ letters, one of them 9+, neither used in more than 5% of
    // past headlines. Catches the same story whose copies are each stored twice (lead and draft).
    const uncommon = shared.filter((t) => t.length >= 7 && !/^\d+$/.test(t) && (freq.df.get(t) ?? 0) <= Math.max(6, Math.round(freq.n * 0.05)));
    if ((rare.length >= 2 && rare.some((t) => t.length >= 8)) || (uncommon.length >= 2 && uncommon.some((t) => t.length >= 9))) {
      return "same story, shared distinctive terms: " + (rare.length >= 2 ? rare : uncommon).join(", ");
    }
  }
  return null;
}

const hoursAgo = (now, hours) => new Date(now - hours * 3600_000).toISOString();

// Stories drafted, blocked, published or posted within the lookback window.
export async function recentStories(env, now, hours = LOOKBACK_HOURS) {
  const { results } = await env.DB.prepare(
    "SELECT p.slug, p.status, p.payload, p.created_at, l.title AS lead_title, l.url AS lead_url FROM pipeline_items p LEFT JOIN leads l ON l.id = p.lead_id WHERE p.created_at >= ? ORDER BY p.created_at DESC LIMIT 400",
  ).bind(hoursAgo(now, hours)).all();
  return results.map((row) => {
    let article = {};
    try { article = JSON.parse(row.payload); } catch { /* unreadable payload */ }
    return { slug: row.slug, status: row.status, title: article.title ?? "", leadTitle: row.lead_title ?? "",
      url: row.lead_url || article.sources?.[0]?.url || "" };
  });
}

export async function titleCorpus(env) {
  const { results: leads } = await env.DB.prepare("SELECT title FROM leads ORDER BY id DESC LIMIT 2000").all();
  const { results: items } = await env.DB.prepare("SELECT payload FROM pipeline_items ORDER BY created_at DESC LIMIT 2000").all();
  const titles = leads.map((r) => r.title);
  for (const row of items) { try { titles.push(JSON.parse(row.payload).title ?? ""); } catch { /* skip */ } }
  return documentFrequency(titles.filter(Boolean));
}

// The earlier story that makes this one a duplicate, with the reason, or null.
// statuses: which pipeline_items statuses count (default: all).
export async function duplicateOf(env, story, now, { hours = LOOKBACK_HOURS, statuses = null, exceptSlug = null } = {}) {
  const recent = await recentStories(env, now, hours);
  const freq = await titleCorpus(env);
  for (const other of recent) {
    if (exceptSlug && other.slug === exceptSlug) continue;
    if (statuses && !statuses.includes(other.status)) continue;
    const reason = nearDuplicateReason(story, other, freq);
    if (reason) return { slug: other.slug, status: other.status, reason };
  }
  return null;
}

// Send-time guard: another dispatch already posted, sending or uncertain on X within the window that
// is the same or a near-duplicate story. Catches drafts that were queued before the draft-time check,
// manual approvals, and two runs that raced.
export async function postedDuplicateOf(env, slug, now = Date.now(), hours = LOOKBACK_HOURS) {
  const mine = await env.DB.prepare(
    "SELECT p.payload, l.title AS lead_title, l.url AS lead_url FROM pipeline_items p LEFT JOIN leads l ON l.id = p.lead_id WHERE p.slug = ?",
  ).bind(slug).first();
  const latest = await env.DB.prepare("SELECT content FROM editions WHERE slug = ? ORDER BY revision DESC LIMIT 1").bind(slug).first();
  let article = {};
  try { article = JSON.parse(latest?.content ?? mine?.payload ?? "{}"); } catch { /* unreadable */ }
  const story = { title: article.title ?? "", leadTitle: mine?.lead_title ?? "", url: mine?.lead_url || article.sources?.[0]?.url || "" };
  if (!story.title && !story.url) return null;
  const { results } = await env.DB.prepare(
    "SELECT d.slug, d.status, d.post_id FROM x_distribution d WHERE d.slug != ? AND d.status IN ('posted','sending','uncertain') AND d.updated_at >= ? ORDER BY d.updated_at DESC LIMIT 300",
  ).bind(slug, new Date(now - hours * 3600_000).toISOString().slice(0, 19).replace("T", " ")).all();
  if (!results.length) return null;
  const freq = await titleCorpus(env);
  for (const row of results) {
    const other = await env.DB.prepare(
      "SELECT p.payload, l.title AS lead_title, l.url AS lead_url FROM pipeline_items p LEFT JOIN leads l ON l.id = p.lead_id WHERE p.slug = ?",
    ).bind(row.slug).first();
    const edition = await env.DB.prepare("SELECT content FROM editions WHERE slug = ? AND published = 1 ORDER BY revision DESC LIMIT 1").bind(row.slug).first();
    let otherArticle = {};
    try { otherArticle = JSON.parse(edition?.content ?? other?.payload ?? "{}"); } catch { /* unreadable */ }
    const reason = nearDuplicateReason(story, { title: otherArticle.title ?? "", leadTitle: other?.lead_title ?? "",
      url: other?.lead_url || otherArticle.sources?.[0]?.url || "" }, freq);
    if (reason) return { slug: row.slug, status: row.status, postId: row.post_id, reason };
  }
  return null;
}
