// Active primary-source lookup for wire tips (Josh, 2026-12-20 11:35 Paramaribo: "For Wire tip of the
// source isn't attached, we should find the source and attach it."). Runs only after the embedded
// primary link and the existing registry resolver both found nothing, and only for tips that already
// passed the beat and stakes gates.
//
// Searches live, machine-readable primary APIs chosen by the tip's topic signals, then attaches a
// candidate only when it is a verified HTTP 200 non-PDF primary document AND it overlaps the tip on a
// distinctive entity/topic and on date. Anything else is rejected and the tip stays unresolved.
import { isPrimaryUrl } from "./config.mjs";
import { decode, parseFeed } from "./feeds.mjs";
import { federalRegisterApiUrl, fetchEvidence, usaspendingApiUrl } from "./evidence.mjs";

export const ACTIVE_LOOKUP_TIMEOUT_MS = 5000;
export const MAX_QUERIES_PER_TIP = 3;
export const MAX_ACTIVE_TIPS_PER_RUN = 5;
export const MAX_VERIFY_PER_TIP = 3;
const LOOKBACK_DAYS = 45;
const LOOKAHEAD_DAYS = 3;
const MIN_TEXT = 80;
const UA = "DeepClearance-Newsroom/1.0 (+https://deepclearance.com)";

export function createActiveLookupBudget(max = MAX_ACTIVE_TIPS_PER_RUN) {
  return { remaining: Math.max(0, Number(max) || 0), used: 0 };
}

// Words that never identify a subject on their own.
const WEAK = new Set(("the and for with from that this into over after about under says said will have has are was were not but new more than "
  + "just breaking alert update report reports news today court courts federal united states department departments commission office agency "
  + "agencies board committee government officials official president administration house senate congress justice securities exchange "
  + "treasury national general attorney district judge ruling rules rule order orders action actions charges charged says according "
  + "sources source people million billion trillion company companies group corp corporation inc llc first second third year years "
  + "week month days plan plans move moves deal amid could would should may might also its their they them what when where which who "
  + "why how against between during before since while state states city county north south east west global international world "
  + "watch live video photos inside moment moments breaking exclusive opinion analysis explainer highlights updates democrats republicans "
  + "gop republican democrat democratic senator senators representative lawmakers politico reuters associated press guardian").split(" "));

// Headline furniture stripped before terms are read.
const HEADLINE_PREFIX = /^\s*(?:watch|live|video|photos|analysis|opinion|exclusive|explainer|breaking)\s*[:\-\u2013\u2014]\s*/i;

// Wire shorthand expanded to the words the primary record uses.
const ALIASES = [
  [/\bNDAA\b/, "National Defense Authorization Act"],
  [/\bFISA\b/, "Foreign Intelligence Surveillance Act"],
];

const norm = (text) => String(text || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

function tokens(text) {
  return norm(text).replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((t) => t.length >= 4 && !WEAK.has(t) && !/^\d+$/.test(t));
}

// Distinctive subject terms from the tip: proper-noun entities first (multi-word phrases kept whole),
// then other significant words. Returns { phrases, words }.
export function tipTerms(signals, rawText) {
  rawText = String(rawText || "").replace(HEADLINE_PREFIX, "");
  const phrases = [];
  for (const entity of signals?.entities || []) {
    const e = String(entity || "").trim();
    const words = norm(e).replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter(Boolean);
    if (!words.length || words.every((w) => WEAK.has(w) || w.length < 3)) continue;
    if (!phrases.some((p) => norm(p) === norm(e))) phrases.push(e);
  }
  for (const [pattern, expansion] of ALIASES) {
    if (pattern.test(rawText) && !phrases.includes(expansion)) phrases.unshift(expansion);
  }
  // Drop a phrase that is only a headline lead-in plus a name ("Moment Trump", "Inside Luigi") when the
  // name itself is also present.
  const cleaned = phrases.filter((p) => {
    const words = p.split(/\s+/);
    if (words.length < 2 || !WEAK.has(norm(words[0]))) return true;
    const rest = norm(words.slice(1).join(" "));
    return !phrases.some((q) => q !== p && rest.startsWith(norm(q)));
  });
  phrases.length = 0;
  phrases.push(...cleaned);
  const phraseWords = new Set(phrases.flatMap((p) => tokens(p)));
  const words = [...new Set(tokens(rawText))].filter((w) => !phraseWords.has(w));
  return { phrases: phrases.slice(0, 4), words: words.slice(0, 8) };
}

// Query string sent to a search API: the most distinctive phrase, else the top significant words.
export function queryTerm(terms) {
  const subject = terms.phrases.filter((p) => !isAgencyPhrase(p));
  const multi = subject.find((p) => /\s/.test(p.trim()));
  if (multi) return multi;
  if (subject.length >= 2) return subject[0] + " " + subject[1];
  if (subject.length === 1) return terms.words.length && subject[0].length <= 5 ? subject[0] + " " + terms.words[0] : subject[0];
  if (terms.words.length) return terms.words.slice(0, 3).join(" ");
  if (terms.phrases.length) return terms.phrases[0];
  return "";
}

const AGENCY_PHRASE = /^(?:(?:u\.?s\.?|united states|us) )?(?:doj|justice|department of justice|justice department|fbi|federal bureau of investigation|sec|securities and exchange commission|cftc|ftc|federal trade commission|treasury|treasury department|ofac|fincen|federal reserve|fed|dhs|homeland security|department of homeland security|pentagon|defense department|department of defense|cia|irs|epa|fda|occ|cfpb|gao|congress|senate|house|white house|state department|commerce department|coast guard|uscg|u\.s\. coast guard|security|guard|coast|department|office|bureau|administration|agency|service)$/i;
export function isAgencyPhrase(phrase) {
  return AGENCY_PHRASE.test(norm(phrase).replace(/[^a-z0-9. ]+/g, " ").replace(/\s+/g, " ").trim());
}

function phraseInText(phrase, haystack) {
  const p = norm(phrase).replace(/[^a-z0-9]+/g, " ").trim();
  if (!p) return false;
  const hay = " " + norm(haystack).replace(/[^a-z0-9]+/g, " ") + " ";
  if (hay.includes(" " + p + " ")) return true;
  const parts = p.split(" ").filter((w) => w.length >= 4 && !WEAK.has(w));
  return parts.length >= 2 && parts.every((w) => hay.includes(" " + w + " "));
}

// Specifics a tip states that the attached record must also show: dollar figures ("$13.3 million")
// and distinctive lowercase topic nouns ("gearboxes"). A record that names the same contractor but a
// different award (a $14K parts order instead of the $13.3M gearbox overhaul) fails this check.
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
export function tipSpecifics(rawText) {
  const text = String(rawText || "");
  const amounts = [];
  const re = /\$\s?(\d[\d,]*(?:\.\d+)?)\s*(trillion|billion|million|thousand|[tbmk]\b)?/gi;
  for (let m; (m = re.exec(text)); ) {
    const n = Number(m[1].replace(/,/g, ""));
    const unit = (m[2] || "").toLowerCase();
    const mult = { trillion: 1e12, t: 1e12, billion: 1e9, b: 1e9, million: 1e6, m: 1e6, thousand: 1e3, k: 1e3 }[unit] || 1;
    if (Number.isFinite(n)) amounts.push({ value: n * mult, decimals: (m[1].split(".")[1] || "").length, mult });
  }
  const phraseWords = new Set();
  const nouns = [];
  for (const w of text.replace(HEADLINE_PREFIX, "").split(/\s+/)) {
    const clean = w.replace(/[^A-Za-z-]/g, "");
    if (!clean || /^[A-Z]/.test(clean)) continue;
    for (const t of tokens(clean)) if (!phraseWords.has(t) && !nouns.includes(t) && t.length >= 5) nouns.push(t);
  }
  return { amounts, nouns: nouns.slice(0, 6) };
}

function amountMatches(a, hay, candidateAmount) {
  // The tip rounds ("$13.3 million"); accept a record value that rounds to the stated figure.
  const tol = 0.5 * Math.pow(10, -a.decimals) * a.mult + 1;
  if (Number.isFinite(candidateAmount) && Math.abs(Math.abs(candidateAmount) - a.value) <= tol) return true;
  const re = /\$?\s?(\d[\d,]*(?:\.\d+)?)\s*(trillion|billion|million|thousand)?/gi;
  for (let m; (m = re.exec(hay)); ) {
    const n = Number(m[1].replace(/,/g, ""));
    const mult = { trillion: 1e12, billion: 1e9, million: 1e6, thousand: 1e3 }[(m[2] || "").toLowerCase()] || 1;
    if (Number.isFinite(n) && Math.abs(n * mult - a.value) <= tol) return true;
  }
  return false;
}

export function specificsCheck(specifics, text, candidateAmount) {
  if (!specifics) return { ok: true, matched: [] };
  const hay = String(text || "");
  const matched = [];
  for (const a of specifics.amounts) {
    if (!amountMatches(a, hay, candidateAmount)) return { ok: false, matched, reason: "stated dollar amount not in record" };
    matched.push("$" + a.value);
  }
  if (specifics.nouns.length) {
    const words = new Set(tokens(hay).flatMap((w) => [w, w.replace(/s$/, "")]));
    const hit = specifics.nouns.filter((n) => words.has(n) || words.has(n.replace(/s$/, "")));
    if (!hit.length) return { ok: false, matched, reason: "tip topic words absent from record" };
    matched.push(...hit);
  }
  return { ok: true, matched };
}

// Deterministic entity/topic overlap between the tip and a candidate record.
//  - bill / docket / case references in the tip must appear in the record;
//  - otherwise a distinctive proper-noun phrase from the tip must appear, or, when the tip names no
//    such phrase, at least two significant topic words must appear.
export function overlapCheck(signals, terms, candidateText) {
  const hay = String(candidateText || "");
  const lower = norm(hay);
  if (signals?.billRef) {
    const typeOk = new RegExp("(?:\\b" + signals.billRef.type + "\\b|" + signals.billRef.slug + ")", "i").test(lower)
      || lower.includes(norm(signals.billRef.label).replace(/\s/g, ""));
    return new RegExp("\\b" + signals.billRef.number + "\\b").test(lower) && typeOk
      ? { ok: true, matched: [signals.billRef.display] } : { ok: false, matched: [] };
  }
  if (signals?.docketRef) {
    return lower.includes(norm(signals.docketRef)) ? { ok: true, matched: [signals.docketRef] } : { ok: false, matched: [] };
  }
  if (signals?.caseName) {
    const parties = signals.caseName.split(/\s+v\.\s+/i).map((p) => p.trim()).filter((p) => tokens(p).length);
    const hit = parties.filter((p) => phraseInText(p, hay));
    return hit.length ? { ok: true, matched: hit } : { ok: false, matched: [] };
  }
  const subjectPhrases = terms.phrases.filter((p) => !isAgencyPhrase(p));
  if (subjectPhrases.length) {
    const hit = subjectPhrases.filter((p) => phraseInText(p, hay));
    return hit.length ? { ok: true, matched: hit } : { ok: false, matched: [] };
  }
  const words = new Set(tokens(hay));
  const hit = terms.words.filter((w) => words.has(w));
  return hit.length >= 2 ? { ok: true, matched: hit } : { ok: false, matched: hit };
}

const dayMs = 86400_000;
export function dateWindow(tipDate, nowMs) {
  const anchor = Date.parse(tipDate || "") || nowMs;
  return { from: anchor - LOOKBACK_DAYS * dayMs, to: anchor + LOOKAHEAD_DAYS * dayMs };
}

// A candidate date must fall inside the window around the tip. Unknown dates are allowed only for
// records whose own text is checked (the caller still requires overlap).
export function dateInWindow(candidateDate, window) {
  if (!candidateDate) return true;
  const t = typeof candidateDate === "number" ? candidateDate * (candidateDate < 1e11 ? 1000 : 1) : Date.parse(candidateDate);
  if (!Number.isFinite(t)) return true;
  return t >= window.from && t <= window.to;
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

async function get(fetchImpl, url, init = {}, timeoutMs = ACTIVE_LOOKUP_TIMEOUT_MS) {
  const response = await fetchImpl(url, {
    ...init,
    headers: { "user-agent": UA, accept: "application/json, application/atom+xml, application/xml, text/xml, */*", ...(init.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response;
}

const json = async (response) => { try { return JSON.parse(await response.text()); } catch { return null; } };

const BILL_SLUGS = { HR: "house-bill", S: "senate-bill", HJRES: "house-joint-resolution", SJRES: "senate-joint-resolution",
  HCONRES: "house-concurrent-resolution", SCONRES: "senate-concurrent-resolution", HRES: "house-resolution", SRES: "senate-resolution" };
const ordinal = (n) => { const v = Number(n) % 100; const s = v >= 11 && v <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[Number(n) % 10] || "th"); return n + s; };

// Each search returns candidates: { api, url, title, date, hint } where hint is search-result text used
// only to pre-filter; the attached record is always the verified document at url.
const SEARCHES = {
  federal_register: async ({ term, window, fetchImpl, timeoutMs }) => {
    const url = "https://www.federalregister.gov/api/v1/documents.json?conditions%5Bterm%5D=" + encodeURIComponent('"' + term + '"')
      + "&conditions%5Bpublication_date%5D%5Bgte%5D=" + isoDay(window.from) + "&conditions%5Bpublication_date%5D%5Blte%5D=" + isoDay(window.to)
      + "&order=newest&per_page=5";
    const response = await get(fetchImpl, url, {}, timeoutMs);
    if (!response.ok) return [];
    const rows = (await json(response))?.results || [];
    return rows.filter((r) => r.html_url).map((r) => ({ api: "federal_register", url: r.html_url, title: r.title || "",
      date: r.publication_date || null, hint: [r.title, r.abstract, (r.agencies || []).map((a) => a.name).join(" ")].filter(Boolean).join(" ") }));
  },
  doj: async ({ term, fetchImpl, timeoutMs }) => {
    const url = "https://www.justice.gov/api/v1/press_releases.json?pagesize=10&sort=date&direction=DESC&parameters%5Btitle%5D=" + encodeURIComponent(term);
    const response = await get(fetchImpl, url, {}, timeoutMs);
    if (!response.ok) return [];
    const rows = (await json(response))?.results || [];
    return rows.filter((r) => /^https:\/\/www\.justice\.gov\//.test(r.url || "")).map((r) => ({ api: "doj", url: r.url, title: r.title || "",
      date: r.date ? Number(r.date) : null, hint: [r.title, decode(String(r.teaser || ""))].join(" ") }));
  },
  usaspending: async ({ term, window, fetchImpl, timeoutMs }) => {
    const response = await get(fetchImpl, "https://api.usaspending.gov/api/v2/search/spending_by_award/", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        filters: { keywords: [term], award_type_codes: ["A", "B", "C", "D"], time_period: [{ start_date: isoDay(window.from), end_date: isoDay(window.to) }] },
        fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Description", "Start Date", "generated_internal_id"],
        limit: 5, sort: "Start Date", order: "desc",
      }),
    }, timeoutMs);
    if (!response.ok) return [];
    const rows = (await json(response))?.results || [];
    return rows.filter((r) => r.generated_internal_id).map((r) => ({ api: "usaspending",
      url: "https://www.usaspending.gov/award/" + encodeURIComponent(r.generated_internal_id), title: r["Recipient Name"] || "",
      date: r["Start Date"] || null, amount: Number(r["Award Amount"]),
      hint: [r["Recipient Name"], r["Awarding Agency"], r.Description].filter(Boolean).join(" ") }));
  },
  courtlistener: async ({ term, signals, fetchImpl, timeoutMs, env }) => {
    const q = signals?.caseName || term;
    if (env?.COURTLISTENER_TOKEN) {
      const url = "https://www.courtlistener.com/api/rest/v4/search/?type=r&order_by=dateFiled%20desc&q=" + encodeURIComponent('"' + q + '"');
      const response = await get(fetchImpl, url, { headers: { authorization: "Token " + env.COURTLISTENER_TOKEN } }, timeoutMs);
      if (!response.ok) return [];
      const rows = (await json(response))?.results || [];
      return rows.filter((r) => r.docket_absolute_url).map((r) => ({ api: "courtlistener",
        url: "https://www.courtlistener.com" + r.docket_absolute_url, title: r.caseName || r.case_name || "",
        date: r.dateFiled || null, hint: [r.caseName || r.case_name, r.suitNature, r.cause].filter(Boolean).join(" ") }));
    }
    // Unauthenticated REST search is 401/403; the public search Atom feed answers 200.
    const url = "https://www.courtlistener.com/feed/search/?type=r&order_by=dateFiled%20desc&q=" + encodeURIComponent('"' + q + '"');
    const response = await get(fetchImpl, url, {}, timeoutMs);
    if (!response.ok) return [];
    return parseFeed(await response.text(), 10).map((item) => ({ api: "courtlistener", url: item.url, title: item.title,
      date: item.publishedAt, hint: item.title + " " + item.summary }));
  },
  sec_edgar: async ({ term, window, fetchImpl, timeoutMs }) => {
    const url = "https://efts.sec.gov/LATEST/search-index?q=" + encodeURIComponent('"' + term + '"')
      + "&dateRange=custom&startdt=" + isoDay(window.from) + "&enddt=" + isoDay(window.to);
    const response = await get(fetchImpl, url, {}, timeoutMs);
    if (!response.ok) return [];
    const hits = (await json(response))?.hits?.hits || [];
    return hits.slice(0, 10).map((hit) => {
      const src = hit._source || {};
      const [adsh, file] = String(hit._id || "").split(":");
      const cik = String(Number((src.ciks || [])[0] || ""));
      if (!adsh || !file || !cik || cik === "0") return null;
      const names = (src.display_names || []).join(", ");
      return { api: "sec_edgar", url: "https://www.sec.gov/Archives/edgar/data/" + cik + "/" + adsh.replace(/-/g, "") + "/" + file,
        title: names, date: src.file_date || null, hint: names + " " + (src.form || "") };
    }).filter(Boolean);
  },
  congress: async ({ terms, signals, fetchImpl, timeoutMs, env }) => {
    // No keyword search on api.congress.gov: list the current Congress by latest update and match titles.
    const key = env?.CONGRESS_API_KEY || "DEMO_KEY";
    const congress = signals?.billRef?.congress || 119;
    if (signals?.billRef) {
      const ref = signals.billRef;
      const slug = ref.slug;
      return [{ api: "congress", url: "https://www.congress.gov/bill/" + ordinal(ref.congress) + "-congress/" + slug + "/" + ref.number,
        title: ref.display, date: null, hint: ref.display }];
    }
    const url = "https://api.congress.gov/v3/bill/" + congress + "?api_key=" + encodeURIComponent(key) + "&limit=250&sort=updateDate+desc&format=json";
    const response = await get(fetchImpl, url, {}, timeoutMs);
    if (!response.ok) return [];
    const rows = (await json(response))?.bills || [];
    return rows.filter((b) => BILL_SLUGS[String(b.type || "").toUpperCase()])
      .filter((b) => terms.phrases.some((p) => phraseInText(p, b.title || "")) || terms.words.filter((w) => tokens(b.title).includes(w)).length >= 2)
      .slice(0, 3)
      .map((b) => ({ api: "congress", title: b.title || "", date: b.latestAction?.actionDate || null, hint: b.title || "",
        url: "https://www.congress.gov/bill/" + ordinal(b.congress) + "-congress/" + BILL_SLUGS[String(b.type).toUpperCase()] + "/" + b.number }));
  },
};

const ROUTES = [
  ["courtlistener", /\b(?:lawsuit|sued|sues|suing|judge|court|docket|unsealed|sealed|indict\w*|injunction|ruling|appeal\w*|jury|trial|verdict|plaintiff|v\.)\b/i],
  ["doj", /\b(?:doj|justice department|department of justice|prosecutors?|sentenced|pleaded guilty|pleads guilty|convicted|extradited|indicted|indictment|fbi)\b/i],
  ["usaspending", /\b(?:contract|contracts|award|awarded|awards|pentagon|contractor|procurement|sole[- ]source|grant)\b/i],
  ["congress", /\b(?:bill|congress|senate|house|lawmakers|veto(?:ed|es)?|legislation|NDAA|FISA)\b/i],
  ["sec_edgar", /\b(?:sec|securities|8-k|10-k|shareholders?|investors?)\b/i],
  ["federal_register", /\b(?:rule|rules|regulation\w*|agency|sanctions?|sanctioned|export\w*|order|treasury|ofac|fincen|tariffs?|federal register|ban|banned)\b/i],
];
const FALLBACK = ["federal_register", "doj"];

// APIs to query for this tip, in priority order, capped at maxQueries.
export function routeActiveLookup(rawText, signals = {}, maxQueries = MAX_QUERIES_PER_TIP) {
  const picked = [];
  const add = (name) => { if (SEARCHES[name] && !picked.includes(name)) picked.push(name); };
  if (signals.billRef) add("congress");
  if (signals.docketRef || signals.caseName) add("courtlistener");
  for (const [name, pattern] of ROUTES) if (pattern.test(rawText)) add(name);
  for (const name of FALLBACK) if (picked.length < Math.min(2, maxQueries)) add(name);
  return picked.slice(0, maxQueries);
}

const isPdf = (url, contentType = "") => /\.pdf(?:$|[?#])/i.test(String(url || "")) || /application\/pdf/i.test(contentType);

// Verifies a candidate is a readable HTTP 200 non-PDF primary document and returns its text.
async function verifyCandidate(candidate, primaryDomains, env, now, fetchImpl, timeoutMs) {
  if (!isPrimaryUrl(candidate.url, primaryDomains) || isPdf(candidate.url)) return null;
  let evidence;
  if (fetchImpl === globalThis.fetch) {
    evidence = await withTimeout(fetchEvidence(candidate.url, now, env), timeoutMs + 3000);
  } else {
    evidence = await fetchVia(fetchImpl, candidate.url, env, now, timeoutMs);
  }
  if (!evidence || !evidence.ok || evidence.status !== 200) return null;
  if (isPdf(evidence.finalUrl, evidence.contentType)) return null;
  if (!isPrimaryUrl(evidence.finalUrl || candidate.url, primaryDomains)) return null;
  const text = String(evidence.text || "");
  if (text.trim().length < MIN_TEXT) return null;
  return { ...evidence, text };
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("verify timeout")), ms))]).catch(() => null);
}

// Injectable-fetch variant of the evidence read, used by tests. Mirrors the JSON adapters for
// Federal Register and USASpending so the public page URL stays the record URL.
async function fetchVia(fetchImpl, url, env, now, timeoutMs) {
  const frApi = federalRegisterApiUrl(url);
  const usaApi = frApi ? null : usaspendingApiUrl(url);
  const response = await get(fetchImpl, frApi || usaApi || url, {}, timeoutMs);
  const type = response.headers.get("content-type") || "";
  const raw = await response.text();
  let text;
  if (frApi || usaApi) {
    const data = (() => { try { return JSON.parse(raw); } catch { return null; } })();
    text = data ? decode(JSON.stringify(data).replace(/[{}\[\]"]/g, " ")) : "";
    if (frApi && data?.body_html_url) {
      const body = await get(fetchImpl, data.body_html_url, {}, timeoutMs).catch(() => null);
      if (body?.ok) text += " " + decode(await body.text());
    }
  } else {
    text = /html|xml|text|json/.test(type) ? decode(raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")) : "";
  }
  return { url, finalUrl: frApi || usaApi ? url : (response.url || url), status: response.status, ok: response.ok,
    contentType: type, fetchedAt: now().toISOString(), text };
}

// Finds and attaches a primary record for a wire tip. Fail-closed: returns { ok: false, ... } unless a
// candidate passes HTTP 200, non-PDF, primary-domain, substantive-text, entity/topic overlap and date.
export async function activePrimaryLookup(tip, signals, primaryDomains, env = {}, now = () => new Date(), options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs) || ACTIVE_LOOKUP_TIMEOUT_MS;
  const maxQueries = Math.max(0, Math.min(Number(options.maxQueries ?? MAX_QUERIES_PER_TIP), MAX_QUERIES_PER_TIP));
  const budget = options.budget || null;
  const attempts = [];
  if (budget && budget.remaining <= 0) return { ok: false, reason: "active lookup budget exhausted", attempts, searched: false };
  if (budget) { budget.remaining--; budget.used++; }

  const title = String(tip?.title || tip?.claim_text || "");
  const rawText = [title, tip?.summary].filter(Boolean).join(" ");
  const terms = tipTerms(signals, rawText);
  const specifics = tipSpecifics(rawText);
  const term = queryTerm(terms);
  if (!term) return { ok: false, reason: "no distinctive search term", attempts, searched: false };
  const window = dateWindow(tip?.publishedAt || tip?.published_at, now().getTime());
  const apis = routeActiveLookup(rawText, signals, maxQueries);
  let verified = 0;

  for (const api of apis) {
    let candidates = [];
    try {
      candidates = await SEARCHES[api]({ term, terms, signals, window, fetchImpl, timeoutMs, env });
      attempts.push({ api, query: term, candidates: candidates.length });
    } catch (error) {
      attempts.push({ api, query: term, error: String(error?.name || error?.message || "error") });
      continue;
    }
    for (const candidate of candidates) {
      if (!dateInWindow(candidate.date, window)) continue;
      // Cheap pre-filter on the search hit before spending a verification fetch.
      if (!overlapCheck(signals, terms, candidate.title + " " + candidate.hint).ok) continue;
      // Pre-filter on the stated dollar amount only; search-hit titles are too thin for topic words,
      // which are checked against the verified document text below.
      if (specifics.amounts.length && Number.isFinite(candidate.amount)
        && !specificsCheck({ amounts: specifics.amounts, nouns: [] }, candidate.title + " " + candidate.hint, candidate.amount).ok) continue;
      if (verified >= MAX_VERIFY_PER_TIP) break;
      verified++;
      let evidence = null;
      try { evidence = await verifyCandidate(candidate, primaryDomains, env, now, fetchImpl, timeoutMs); } catch { evidence = null; }
      if (!evidence) { attempts.push({ api, rejected: candidate.url, reason: "not a verified HTTP 200 non-PDF primary document" }); continue; }
      const overlap = overlapCheck(signals, terms, candidate.title + " " + evidence.text);
      if (!overlap.ok) { attempts.push({ api, rejected: candidate.url, reason: "entity/topic overlap failed" }); continue; }
      const spec = specificsCheck(specifics, candidate.title + " " + candidate.hint + " " + evidence.text, candidate.amount);
      if (!spec.ok) { attempts.push({ api, rejected: candidate.url, reason: spec.reason }); continue; }
      overlap.matched = [...overlap.matched, ...spec.matched];
      return {
        ok: true,
        url: evidence.finalUrl || candidate.url,
        api,
        method: "active_api_search",
        fetchedAt: evidence.fetchedAt,
        excerpt: evidence.text.slice(0, 1200),
        matched: overlap.matched,
        candidateDate: candidate.date ?? null,
        attempts,
        searched: true,
      };
    }
  }
  return { ok: false, reason: "active lookup found no verified match", attempts, searched: true };
}
