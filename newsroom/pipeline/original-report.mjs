// Original-report fallback for linkless tips (Josh, 2026-12-28: "You should be able to find the source
// and add it"). When no government or court record can be attached, look for the news report the tip
// itself cites ("per Channel 12") and attach that article, marked as an original report, never as a
// primary record. Fail-closed: nothing is attached unless the article is fetched (HTTP 200, not a PDF,
// not a bot wall), carries real body text, names the tip's people/institutions, and is dated close to
// the tip.

// Josh, 2026-12-28 17:37 Paramaribo: "Yes, count a blocked outlet's own RSS item as evidence."
// Only for an article from the outlet's own first-party RSS feed whose page is bot-walled.
export const MIN_RSS_EVIDENCE_TEXT = 80;
const RSS_EVIDENCE_MARK = "[rss_evidence]";

export function rssItemEvidence(candidate, names, tipDate, nowMs) {
  if (candidate?.source !== "rss") return { ok: false, reason: "not from the outlet's own RSS feed" };
  const text = [candidate.title, candidate.description].map((s) => String(s || "").trim()).filter(Boolean).join(". ");
  if (text.length < MIN_RSS_EVIDENCE_TEXT) return { ok: false, reason: "RSS item text too thin" };
  if (!candidate.date || !Number.isFinite(Date.parse(candidate.date))) return { ok: false, reason: "RSS item has no date" };
  if (!reportDateOk(candidate.date, tipDate, nowMs)) return { ok: false, reason: "RSS item date outside window" };
  const overlap = reportOverlap(names, text);
  if (!overlap.ok) return { ok: false, reason: "RSS item does not name the tip's people or institutions" };
  return { ok: true, text, matched: overlap.matched };
}

export const ORIGINAL_REPORT_TIMEOUT_MS = 6000;
export const MAX_REPORT_QUERIES_PER_TIP = 3;
export const MAX_REPORT_VERIFY_PER_TIP = 3;
export const REPORT_LOOKBACK_DAYS = 4;
export const REPORT_LOOKAHEAD_DAYS = 2;
const MIN_BODY = 300;
const UA = "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)";

// Cited outlets -> their domains, section RSS feeds (recent items) and the language Google News
// indexes them in. Only outlets whose feeds or articles were reachable are listed with feeds.
export const CITED_OUTLETS = [
  { name: "Channel 12", cite: /\b(?:israel(?:i)?\s+)?channel\s*12\b|\bN12\b|\bkeshet\s*12\b/i, domains: ["mako.co.il", "n12.co.il"],
    feeds: ["https://rcs.mako.co.il/rss/news-israel.xml", "https://rcs.mako.co.il/rss/news-military.xml", "https://rcs.mako.co.il/rss/news-world.xml"], lang: "he" },
  { name: "Channel 13", cite: /\bchannel\s*13\b|\breshet\s*13\b/i, domains: ["13tv.co.il", "reshet.tv"], feeds: [], lang: "he" },
  { name: "Kan", cite: /\bkan(?:\s*11|\s*news)?\b|\bkan\.org\.il\b/i, domains: ["kan.org.il"], feeds: [], lang: "he" },
  { name: "Haaretz", cite: /\bhaaretz\b/i, domains: ["haaretz.com", "haaretz.co.il"], feeds: ["https://www.haaretz.com/srv/israel-news-rss"], lang: "en" },
  { name: "Times of Israel", cite: /\btimes of israel\b/i, domains: ["timesofisrael.com"], feeds: [], lang: "en" },
  { name: "Jerusalem Post", cite: /\bjerusalem post\b|\bjpost\b/i, domains: ["jpost.com"], feeds: ["https://www.jpost.com/rss/rssfeedsfrontpage.aspx"], lang: "en" },
  { name: "Ynet", cite: /\bynet(?:news)?\b/i, domains: ["ynetnews.com", "ynet.co.il"], feeds: ["https://www.ynet.co.il/Integration/StoryRss2.xml"], lang: "he" },
  { name: "i24NEWS", cite: /\bi24\s*news\b/i, domains: ["i24news.tv"], feeds: [], lang: "en" },
  { name: "Axios", cite: /\baxios\b/i, domains: ["axios.com"], feeds: ["https://www.axios.com/feeds/feed.rss"], lang: "en" },
  { name: "BBC", cite: /\bBBC\b/, domains: ["bbc.com", "bbc.co.uk"], feeds: ["https://feeds.bbci.co.uk/news/world/rss.xml"], lang: "en" },
];

export function citedOutlets(text) {
  const raw = String(text || "");
  // Only outlets the tip attributes the claim to ("per X", "according to X", "X reported", "X reports").
  return CITED_OUTLETS.filter((outlet) => {
    const m = raw.match(outlet.cite);
    if (!m) return false;
    const before = raw.slice(Math.max(0, m.index - 30), m.index).toLowerCase();
    const after = raw.slice(m.index + m[0].length, m.index + m[0].length + 30).toLowerCase();
    return /\b(?:per|according to|cited|citing|via|reported by|reports? from)\s+(?:israel(?:i)?(?:'s)?\s+)?$/.test(before)
      || /^\s*(?:news\s+)?(?:reported|reports|says|said)\b/.test(after);
  });
}

export function isOriginalReportUrl(url, outlets = CITED_OUTLETS) {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" && protocol !== "http:") return false;
    const host = hostname.toLowerCase();
    return outlets.some((o) => o.domains.some((d) => host === d || host.endsWith("." + d)));
  } catch { return false; }
}

// Latin-script names -> Hebrew spellings, so a Hebrew article can be matched to an English tip.
const HEBREW_NAMES = {
  eisenkot: ["איזנקוט", "אייזנקוט"], netanyahu: ["נתניהו"], bennett: ["בנט"], lapid: ["לפיד"], gantz: ["גנץ"],
  liberman: ["ליברמן"], smotrich: ["סמוטריץ"], "ben gvir": ["בן גביר"], gallant: ["גלנט"], katz: ["כץ"],
  trump: ["טראמפ"], biden: ["ביידן"], hamas: ["חמאס"], hezbollah: ["חיזבאללה"], iran: ["איראן"], israel: ["ישראל"],
  knesset: ["כנסת"], mossad: ["מוסד"], gaza: ["עזה"], lebanon: ["לבנון"], syria: ["סוריה"],
};

const GENERIC = new Set(["breaking", "report", "reports", "reported", "israeli", "israel's", "prime", "minister", "channel",
  "news", "team", "office", "source", "sources", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);

// Named people/institutions in the tip: capitalized words not at a sentence start are kept too.
export function tipNames(text) {
  const raw = String(text || "").replace(/https?:\/\/\S+/g, " ");
  const names = [];
  for (const m of raw.matchAll(/\b([A-Z][a-z'’-]+(?:\s+[A-Z][a-z'’-]+){0,2})\b/g)) {
    const phrase = m[1].replace(/[’']s$/, "");
    const words = phrase.split(/\s+/).filter((w) => !GENERIC.has(w.toLowerCase()));
    if (!words.length) continue;
    const cleaned = words.join(" ");
    if (cleaned.length < 3 || /^(?:BREAKING|JUST IN)$/i.test(cleaned)) continue;
    if (!names.some((n) => n.toLowerCase() === cleaned.toLowerCase())) names.push(cleaned);
  }
  return names.slice(0, 6);
}

function nameInText(name, hay) {
  const lower = hay.toLowerCase();
  const parts = name.toLowerCase().split(/\s+/);
  // Surname alone is enough for a person ("Gadi Eisenkot" -> "Eisenkot").
  const surname = parts[parts.length - 1];
  if (surname.length >= 3 && new RegExp("\\b" + surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(lower)) return true;
  for (const part of parts) for (const heb of HEBREW_NAMES[part] || []) if (hay.includes(heb)) return true;
  for (const heb of HEBREW_NAMES[name.toLowerCase()] || []) if (hay.includes(heb)) return true;
  return false;
}

// Every distinct named entity group must be represented: at least two names when the tip has two.
export function reportOverlap(names, text) {
  const matched = names.filter((n) => nameInText(n, text));
  const distinct = new Set(matched.map((n) => n.toLowerCase().split(/\s+/).pop()));
  const need = Math.min(2, new Set(names.map((n) => n.toLowerCase().split(/\s+/).pop())).size);
  return { ok: need > 0 && distinct.size >= need, matched };
}

const decode = (s) => String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const stripTags = (s) => decode(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const tag = (block, name) => {
  const m = block.match(new RegExp("<" + name + "[^>]*>([\\s\\S]*?)</" + name + ">", "i"));
  return m ? m[1] : "";
};

export function parseFeedItems(xml) {
  const items = [];
  for (const m of String(xml || "").matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)) {
    const block = m[0];
    let link = stripTags(tag(block, "link"));
    if (!link) link = (block.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
    // Bing News wraps the publisher URL in a redirect parameter.
    try {
      const u = new URL(link);
      if (/(^|\.)bing\.com$/.test(u.hostname) && u.searchParams.get("url")) link = u.searchParams.get("url");
    } catch { /* keep */ }
    items.push({ title: stripTags(tag(block, "title")), link, description: stripTags(tag(block, "description")),
      date: stripTags(tag(block, "pubDate")) || stripTags(tag(block, "published")) || stripTags(tag(block, "updated")) || null });
  }
  return items;
}

const dayMs = 86400_000;
export function reportDateOk(date, tipDate, nowMs) {
  if (!date) return true;
  const t = Date.parse(date);
  if (!Number.isFinite(t)) return true;
  const anchor = Date.parse(tipDate || "") || nowMs;
  return t >= anchor - REPORT_LOOKBACK_DAYS * dayMs && t <= anchor + REPORT_LOOKAHEAD_DAYS * dayMs;
}

const BOT_WALL_RE = /radware|perfdrive|captcha|cf-chl|attention required|access denied|are you a robot/i;

async function get(fetchImpl, url, timeoutMs) {
  return fetchImpl(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
}

function googleNewsUrl(outlet, query) {
  const q = encodeURIComponent(`site:${outlet.domains[0]} ${query}`);
  return outlet.lang === "he"
    ? `https://news.google.com/rss/search?q=${q}&hl=he&gl=IL&ceid=IL:he`
    : `https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`;
}
const bingNewsUrl = (outlet, query) =>
  "https://www.bing.com/news/search?q=" + encodeURIComponent(`site:${outlet.domains[0]} ${query}`) + "&format=rss&mkt=en-US";

// Google News links do not expose the publisher URL without running scripts; resolve only when the
// item's own link is already on the outlet domain. Otherwise the item is used only for discovery and
// skipped, because the attached link must be the outlet's article.
function onOutlet(url, outlet) {
  return isOriginalReportUrl(url, [outlet]);
}

export async function findOriginalReport(tip, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs) || ORIGINAL_REPORT_TIMEOUT_MS;
  const nowMs = (options.now ? options.now() : new Date()).getTime();
  const text = [tip?.title, tip?.summary].filter(Boolean).join(" ");
  const attempts = [];
  const outlets = citedOutlets(text);
  if (!outlets.length) return { ok: false, reason: "tip cites no known outlet", attempts };
  let withoutOutlets = text;
  for (const o of CITED_OUTLETS) withoutOutlets = withoutOutlets.replace(new RegExp(o.cite.source, "gi"), " ");
  const names = tipNames(withoutOutlets);
  if (!names.length) return { ok: false, reason: "tip names no people or institutions to match", attempts };
  const query = names.slice(0, 3).map((n) => n.split(/\s+/).pop()).join(" ");
  let queries = 0;
  let verifies = 0;

  for (const outlet of outlets) {
    // Search first: it reaches older articles. Section RSS only holds the last few days.
    const sources = [
      { kind: "bing_news", url: bingNewsUrl(outlet, query) },
      { kind: "google_news", url: googleNewsUrl(outlet, query) },
      ...outlet.feeds.map((url) => ({ kind: "rss", url })),
    ];
    const candidates = [];
    for (const source of sources) {
      if (queries >= MAX_REPORT_QUERIES_PER_TIP) break;
      queries++;
      try {
        const response = await get(fetchImpl, source.url, timeoutMs);
        if (!response.ok) { attempts.push({ outlet: outlet.name, source: source.kind, status: response.status }); continue; }
        const items = parseFeedItems(await response.text());
        attempts.push({ outlet: outlet.name, source: source.kind, status: response.status, items: items.length });
        for (const item of items) candidates.push({ ...item, source: source.kind });
      } catch (error) {
        attempts.push({ outlet: outlet.name, source: source.kind, error: String(error?.name || error?.message || "error") });
      }
    }
    const rssItems = new Map(candidates.filter((c) => c.source === "rss" && c.link).map((c) => [c.link, c]));
    const seen = new Set();
    for (const candidate of candidates) {
      if (verifies >= MAX_REPORT_VERIFY_PER_TIP) break;
      if (!candidate.link || seen.has(candidate.link)) continue;
      seen.add(candidate.link);
      if (!onOutlet(candidate.link, outlet)) {
        if (candidate.source === "google_news") attempts.push({ outlet: outlet.name, skipped: candidate.title.slice(0, 120), reason: "google news link does not expose the publisher URL" });
        continue;
      }
      if (!reportDateOk(candidate.date, tip?.publishedAt, nowMs)) continue;
      // Cheap pre-filter on the headline and snippet before fetching the article.
      if (!reportOverlap(names, candidate.title + " " + candidate.description).ok) continue;
      verifies++;
      const rssFallback = (why) => {
        // The evidence must be the outlet's own RSS item. A candidate discovered elsewhere may use it
        // only if the same article URL also appears in that outlet's first-party feed.
        const item = candidate.source === "rss" ? candidate : rssItems.get(candidate.link);
        if (!item) return null;

        if (/\.pdf(?:$|\?)/i.test(candidate.link) || !onOutlet(candidate.link, outlet)) return null;
        const ev = rssItemEvidence(item, names, tip?.publishedAt, nowMs);
        if (!ev.ok) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: why + "; RSS evidence rejected: " + ev.reason }); return null; }
        attempts.push({ outlet: outlet.name, rssEvidence: candidate.link, reason: why });
        return {
          ok: true,
          url: candidate.link.split("#")[0],
          outlet: outlet.name,
          source_kind: "original_report",
          evidence_kind: "rss_item",
          matched: ev.matched,
          publishedAt: item.date,
          status: null,
          excerpt: ev.text.slice(0, 1200),
          discoveredVia: "rss",
          attempts,
        };
      };
      let response;
      try { response = await get(fetchImpl, candidate.link, timeoutMs); } catch (error) {
        attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "fetch error " + String(error?.name || "") }); continue;
      }
      const type = response.headers.get("content-type") || "";
      const finalUrl = response.url || candidate.link;
      if (response.status === 404 || response.status === 410) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "HTTP " + response.status }); continue; }
      if (response.status === 403 || response.status === 503) {
        const fb = rssFallback("HTTP " + response.status + " bot wall");
        if (fb) return fb;
        attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "HTTP " + response.status }); continue;
      }
      if (response.status !== 200) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "HTTP " + response.status }); continue; }
      if (/pdf/i.test(type) || /\.pdf(?:$|\?)/i.test(finalUrl)) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "PDF" }); continue; }
      const html = await response.text();
      const challengeHost = (() => { try { return /(?:^|\.)perfdrive\.com$/.test(new URL(finalUrl).hostname); } catch { return false; } })();
      if (challengeHost || BOT_WALL_RE.test(html.slice(0, 5000))) {
        const fb = rssFallback("bot wall / challenge page");
        if (fb) return fb;
        attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "bot wall / challenge page" }); continue;
      }
      if (!onOutlet(finalUrl, outlet)) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "redirected off the outlet domain: " + finalUrl }); continue; }
      const body = stripTags(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " "));
      if (body.length < MIN_BODY) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "no real body text" }); continue; }
      const published = (html.match(/(?:article:published_time|datePublished)["']?\s*(?:content=|:)\s*["']([^"']+)/i) || [])[1] || candidate.date;
      if (!reportDateOk(published, tip?.publishedAt, nowMs)) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "article date outside window" }); continue; }
      // The article body itself must name the tip's people; a matching headline is not enough.
      const overlap = reportOverlap(names, body);
      if (!overlap.ok) { attempts.push({ outlet: outlet.name, rejected: candidate.link, reason: "named entities do not overlap" }); continue; }
      return {
        ok: true,
        url: finalUrl.split("#")[0],
        outlet: outlet.name,
        source_kind: "original_report",
        matched: overlap.matched,
        publishedAt: published || null,
        status: response.status,
        excerpt: body.slice(0, 1200),
        discoveredVia: candidate.source,
        attempts,
      };
    }
  }
  return { ok: false, reason: "no verified original report matched", attempts };
}
