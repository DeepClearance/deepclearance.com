// Content checks that keep filler and placeholder drafts off the site and off X, and give every
// dispatch a slug made from its own headline.

const PLACEHOLDER_TITLES = new Set(["untitled", "title", "headline", "no title", "tbd", "n a", "na", "none", "null", "placeholder"]);

// Blank, punctuation-only ("...", "-", "—"), or a placeholder word.
export function isPlaceholderTitle(title) {
  const text = String(title ?? "").normalize("NFKC").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return true;
  const word = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return PLACEHOLDER_TITLES.has(word);
}

// Leading punctuation the model copies from the JSON example or a source label (": SEC Approves ...").
export function cleanTitle(title) {
  return String(title ?? "").replace(/^[\s:;,.\-–—|]+/u, "").trim();
}

// Routine notices that are not news: statistics release calendars, pre-release access lists, range
// firing times, and periodic transparency returns (travel, expenses, hospitality, gifts, meetings).
const ROUTINE_PATTERNS = [
  [/\/statistics\/announcements?\//i, "statistics release announcement"],
  [/\bstatistics?\b.*\b(announcement|release calendar|release dates?)\b|\b(announcement|release calendar)\b.*\bstatistics\b/i, "statistics release announcement"],
  [/pre[\s-]?release[\s-]?access/i, "pre-release access list"],
  [/\bfiring[\s-](times?|notices?)\b|\bhazard notices? for\b.*\b(firing|ranges?)\b/i, "range firing times"],
  [/\btransparency data\b/i, "routine transparency data"],
  [/\b(ministerial|ministers'?|senior officials'?) (overseas )?(travel|expenses|gifts|hospitality|meetings)\b/i, "routine transparency data"],
  [/\b(expenses|gifts|hospitality)[, ].*\b(hospitality|meetings|travel)\b/i, "routine transparency data"],
  [/\bbusiness appointment rules\b/i, "routine transparency data"],
  [/\bgender pay gap report\b/i, "routine transparency data"],
];

export function isHomepageUrl(url) {
  try {
    const parsed = new URL(url);
    return (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search;
  } catch { return false; }
}

// Why a lead or draft is routine filler, or null.
export function fillerReason({ url = "", title = "", summary = "" } = {}) {
  if (url && isHomepageUrl(url)) return "source URL is a site homepage, not an article";
  // GOV.UK slugs use hyphens where titles use spaces.
  let path = "";
  try { path = decodeURIComponent(new URL(url).pathname).replace(/[-_]+/g, " "); } catch { /* no URL */ }
  const text = [title, summary].join("\n");
  for (const [pattern, reason] of ROUTINE_PATTERNS) {
    if (pattern.test(path) || pattern.test(text)) return "routine notice: " + reason;
  }
  return null;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/gi;
export function homepageLinkIn(text) {
  return (String(text ?? "").match(URL_IN_TEXT) || []).some((url) => isHomepageUrl(url.replace(/[.,;:!?]+$/, "")));
}

// Lowercase hyphenated slug from the headline, cut at a word boundary.
export function slugFromTitle(title, maxLength = 80) {
  const full = String(title ?? "").toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "")
    .replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (full.length <= maxLength) return full;
  const cut = full.slice(0, maxLength + 1);
  const boundary = cut.lastIndexOf("-");
  return cut.slice(0, boundary > 0 ? boundary : maxLength).replace(/-+$/g, "");
}

const STOP = new Set(["the", "and", "for", "with", "from", "that", "this", "its", "into", "over", "after", "about", "says",
  "said", "will", "has", "have", "are", "was", "were", "not", "but", "his", "her", "their", "who", "new", "more", "than"]);
const words = (text) => String(text ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((word) => word.length > 2 && !STOP.has(word));

// The model's slug is kept only when every one of its words is a word of the headline. Model slugs on the
// live site carry stray prefixes or come from page furniture ("hmacdill-air-force-base-bomber-arrested",
// "h20-leaders-summit", "hypertext-link", "housing-local-services", "hod-mod-..."), so any slug with a word
// the headline does not have is replaced by a slug made from the headline.
export function slugMatchesTitle(slug, title) {
  const slugWords = words(String(slug ?? "").replace(/-/g, " "));
  if (!slugWords.length) return false;
  const titleWords = new Set(words(cleanTitle(title)));
  return slugWords.every((word) => titleWords.has(word));
}

export function chooseSlug(modelSlug, title) {
  const slug = String(modelSlug ?? "").trim().toLowerCase();
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 100 && slugMatchesTitle(slug, title)) return slug;
  return slugFromTitle(cleanTitle(title));
}

// Posting Guidance (2026-12-17) length limit: three sentences is the scannable upper bound for X copy.
// URLs, decimals ($1.5M, 97.7%), initials (H.R., U.S., Hans K. Hernandez) and common abbreviations
// do not end a sentence.
export const X_MAX_SENTENCES = 3;
const ABBREVIATIONS = ["No", "Nos", "Inc", "Corp", "Co", "Ltd", "Jr", "Sr", "Mr", "Mrs", "Ms", "Dr", "St", "Gov", "Sen", "Rep", "Dept",
  "Gen", "Col", "Lt", "Sgt", "Capt", "Prof", "Ave", "Fig", "approx", "est", "etc", "vs", "v", "Jan", "Feb", "Mar", "Apr", "Jun", "Jul",
  "Aug", "Sep", "Sept", "Oct", "Nov", "Dec"];
const abbreviationPattern = new RegExp("\\b(" + ABBREVIATIONS.join("|") + ")\\.", "g");

export function sentenceCount(text) {
  const value = String(text ?? "")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(\d)\.(\d)/g, "$1$2")
    .replace(/\b(?:[A-Za-z]\.){2,}/g, (match) => match.replace(/\./g, ""))
    .replace(/\b[A-Z]\.(?=\s+[A-Z][a-z])/g, (match) => match.slice(0, -1))
    .replace(abbreviationPattern, "$1");
  return value.split(/[.!?]+["'\u201d\u2019)\]]*(?=\s|$)/).filter((part) => /[\p{L}\p{N}]/u.test(part)).length;
}

// Posting Guidance language rule (Josh, 2026-12-17 20:26 Paramaribo: "explain the acronym in ()"):
// a non-everyday acronym must be explained in parentheses, either "SEC (US securities regulator)" or
// "US securities regulator (SEC)", or left out for plain words. Also allowed: everyday acronyms,
// "Office of X, or OX", a description whose initials spell the acronym, and Roman numerals.
// Dotted forms (U.S., H.R.) are not acronyms here.
const EVERYDAY_ACRONYMS = new Set(["US", "USA", "UK", "EU", "UN", "CEO", "AI", "GDP", "TV", "ID", "DNA", "HIV", "AIDS", "COVID", "NATO",
  "FBI", "CIA", "NASA", "LLC", "PLC", "AM", "PM", "OK"]);
const SMALL_WORDS = new Set(["of", "and", "the", "for", "on", "in", "to", "or", "&", "a", "an"]);
const initials = (words) => words.filter((word) => !SMALL_WORDS.has(word.toLowerCase())).map((word) => word[0].toUpperCase()).join("");

function describedNextTo(acronym, text, index, length) {
  const letters = acronym.length;
  const before = text.slice(0, index).replace(/[(,]\s*$/, "").replace(/\s+or\s*$/i, "").split(/[^A-Za-z&'-]+/).filter(Boolean);
  const after = text.slice(index + length).replace(/^\)?\s*,?\s*(?:the\s+)?/i, "").split(/[^A-Za-z&'-]+/).filter(Boolean);
  const lastWords = [];
  for (let i = before.length - 1; i >= 0 && initials(lastWords).length < letters; i--) lastWords.unshift(before[i]);
  const firstWords = [];
  for (let i = 0; i < after.length && initials(firstWords).length < letters; i++) firstWords.push(after[i]);
  return initials(lastWords) === acronym || initials(firstWords) === acronym;
}

// "SEC (US securities regulator)": the brackets right after the acronym hold plain words.
function explainedInBrackets(text, index, length) {
  const match = text.slice(index + length).match(/^s?\s*\(([^()]*)\)/);
  return Boolean(match) && /\p{Ll}{2,}/u.test(match[1]);
}

// "(SEC)" explains the acronym only when plain words come right before it; "SEC (SEC)" explains nothing.
function explainedAfterDescription(acronym, value) {
  for (const match of value.matchAll(new RegExp("\\(" + acronym + "\\)", "g"))) {
    if (/\p{Ll}{2,}[^()]*$/u.test(value.slice(0, match.index))) return true;
  }
  return false;
}

export function unexplainedAcronyms(text) {
  const value = String(text ?? "").replace(/https?:\/\/\S+/g, " ");
  const found = new Map();
  for (const match of value.matchAll(/\b([A-Z][A-Z0-9&]*[A-Z0-9])s?\b/g)) {
    const acronym = match[1];
    if ((acronym.match(/[A-Z]/g) || []).length < 2 || EVERYDAY_ACRONYMS.has(acronym) || /^[IVXLC]+$/.test(acronym)) continue;
    const explained = explainedAfterDescription(acronym, value) || explainedInBrackets(value, match.index, match[0].length)
      || describedNextTo(acronym, value, match.index, match[0].length);
    found.set(acronym, Boolean(found.get(acronym)) || explained);
  }
  return [...found].filter(([, explained]) => !explained).map(([acronym]) => acronym);
}
