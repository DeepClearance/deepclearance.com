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
  return govukReferenceReason({ url, title });
}

// GOV.UK reference pages, not news: guidance, forms, regulations and manuals that are edited and
// re-dated without anything happening. Their document type is in the page's govuk:format meta tag.
const GOVUK_REFERENCE_FORMATS = new Set(["guidance", "detailed_guide", "form", "regulation", "statutory_guidance", "manual"]);
const NEW_GUIDANCE_DAYS = 7;
const GOVUK_TYPE_PREFIX = /^(?:detailed\s+)?(guidance|form|regulation|statutory guidance)\b\s*[:,]/i;

export function govukReferenceReason({ url = "", title = "", govukFormat = "", govukFirstPublishedAt = "", fetchedAt = "" } = {}) {
  let host = "", path = "";
  try { const parsed = new URL(url); host = parsed.hostname.toLowerCase(); path = decodeURIComponent(parsed.pathname); } catch { /* no URL */ }
  if (host !== "www.gov.uk" && host !== "gov.uk") return null;
  if (govukFormat && GOVUK_REFERENCE_FORMATS.has(govukFormat)) {
    // A guidance page first published in the last few days can announce something new; an older one
    // that reappears in a feed was only edited. Forms, regulations and detailed guides are never news.
    const first = Date.parse(govukFirstPublishedAt);
    const at = Date.parse(fetchedAt) || Date.now();
    const recentGuidance = ["guidance", "statutory_guidance"].includes(govukFormat) && Number.isFinite(first)
      && at - first < NEW_GUIDANCE_DAYS * 86400_000;
    if (!recentGuidance) return "GOV.UK " + govukFormat.replace(/_/g, " ") + " page, not news";
  }
  if (/^\/guidance\//i.test(path)) return "GOV.UK guidance page, not news";
  const prefix = String(title ?? "").trim().match(GOVUK_TYPE_PREFIX);
  if (prefix) return "GOV.UK " + prefix[1].toLowerCase() + " page, not news";
  return null;
}

// Copy about the document as an object rather than about anything that happened: where it is hosted,
// when it was updated, that it is a form or guide, how long it is, or that a page is down.
const META_PATTERNS = [
  [/\b(?:is|are) on (?:their|its|the) (?:website|site|web ?page)\b|\bavailable (?:for download )?(?:on|at|from) the [^.]*\b(?:website|site)\b/i, "says where the document is hosted"],
  [/\b(?:detailed guidance,? regulations,? and rules|guidance, regulations and rules)\b/i, "GOV.UK guidance collection label"],
  [/\b(?:application|claim|nomination|registration) forms?\b|\bquestionnaires?\b/i, "about a form or questionnaire"],
  [/\b(?:last updated|updated on|dated) (?:on )?\d{1,2} [A-Z][a-z]+,? \d{4}|\b(?:last updated|updated on) [A-Z][a-z]+ \d{1,2},? \d{4}/i, "reports only when the page was updated or dated"],
  [/\b(?:unavailable|inaccessible|down|offline) (?:due to|because of|for) (?:maintenance|a technical issue|technical issues)\b|\btechnical issue\b|\bunder maintenance\b/i, "maintenance or error notice"],
  [/\b(?:provides|contains|offers|gives) (?:information|advice|guidance) (?:and (?:information|advice|guidance) )?(?:for|about|on|to)\b/i, "describes what a guide contains"],
];
const LENGTH_META = /\b(?:has|have|runs to|spans|is|contains|comprises)\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:pages|chapters|sections|annexes)\b|\b\d+-(?:page|chapter)\b/i;

// A concrete action, decision or finding by an institution or person.
const ACTION = /\b(?:sentenc\w*|charg\w*|fined?|fines|penalt\w*|settle\w*|settlement|agree[sd]?|ple(?:a|aded|ads)(?: guilty)?|convict\w*|indict\w*|arrest\w*|extradit\w*|veto\w*|sign(?:ed|s)|approv\w*|reject\w*|adopt\w*|order(?:ed|s)?|requir\w*|propos\w*|invit\w* comment|launch\w*|open(?:ed|s)? (?:an? )?investigation|investigat\w*|sued|sues|filed|files|ruled|rules|upheld|revers\w*|appoint\w*|nominat\w*|elect\w*|sanction\w*|banned|bans|suspend\w*|revoke[sd]?|withdr[ae]w\w*|extend\w*|lift(?:ed|s)?|impos\w*|amend\w*|warn\w*|found|finds|conclud\w*|report(?:ed|s)|said|says|stated|announc\w*|publish\w*|issued?|issu(?:es|ing)|releas\w*|displac\w*|fled|killed|died|deaths?|cut|cuts|rais\w*|lower\w*|paid|pays|pay|seeks?|sought|urg\w*|call(?:ed|s)?|certif\w*|award\w*|grant\w*|secur\w*|reach\w*|concluded|disrupt\w*|shut down|enjoin\w*|remov\w*|testif\w*|held|holds|met|meets|meeting|endors\w*|judgment|conviction|fraud|scheme|violat\w*)\b/i;
const SCALE = /[$£€]\s?\d|\b\d[\d,.]*\s*(?:million|billion|trillion|bn|m)\b|\b\d[\d,.]*\s*(?:percent|%)|\b\d[\d,.]*\s+(?:\w+\s+){0,2}(?:people|persons|families|children|households|homes|victims|jobs|workers|mortgages|customers|patients|refugees|migrants|troops|soldiers|attacks|deaths|cases)\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|hundreds|thousands|millions) (?:\w+ )?(?:people|families|children|victims)\b/i;
const COMPARISON = /\b(?:compared (?:with|to)|up from|down from|higher than|lower than|more than|less than|fewer than|increase[sd]? from|decrease[sd]? from|contrary to|instead of|while|whereas|although)\b/i;

const UPDATED_ONLY = /\b(?:has|have|had) been updated\b|\bwas updated (?:on|to)\b/i;
const copy0 = (title, summary, xCopy, paragraphs) => [title, summary, xCopy, ...(Array.isArray(paragraphs) ? paragraphs : [])].join("\n");

export const THIN_COPY_CHARS = 140;
export const X_MIN_ONE_LINE_CHARS = 115;

// Why a draft has too little substance to post, or null. leadTitle is the feed headline, which can
// carry the GOV.UK type label ("Form: ...") that the model's headline drops.
export function substanceReason({ url = "", title = "", summary = "", xCopy = "", paragraphs = [], leadTitle = "", govukFormat = "", govukFirstPublishedAt = "", fetchedAt = "" } = {}) {
  const reference = govukReferenceReason({ url, title: leadTitle || title, govukFormat, govukFirstPublishedAt, fetchedAt })
    || govukReferenceReason({ url, title, govukFormat, govukFirstPublishedAt, fetchedAt });
  if (reference) return reference;
  const headline = [title, leadTitle].join("\n");
  if (/\bdetailed guidance\b/i.test(headline)) return "GOV.UK guidance collection label";
  // "X has been updated" reports an edit to an existing page, not an event, unless the post gives a figure.
  if (UPDATED_ONLY.test(copy0(title, summary, xCopy, paragraphs)) && !SCALE.test(String(xCopy || "") + " " + String(summary || ""))) {
    return "low substance: reports only that a page was updated";
  }
  // A manual is a reference document even on the day it is first published.
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { /* no URL */ }
  if ((host === "www.gov.uk" || host === "gov.uk") && /\bmanuals?\b/i.test(headline + " " + url.replace(/[-_]+/g, " "))) return "GOV.UK manual, not news";
  const copy = [title, summary, xCopy, ...(Array.isArray(paragraphs) ? paragraphs : [])].join("\n");
  const body = [summary, xCopy, ...(Array.isArray(paragraphs) ? paragraphs : [])].filter(Boolean).join(" ");
  const substantive = SCALE.test(body) || COMPARISON.test(body);
  for (const [pattern, reason] of META_PATTERNS) {
    if (pattern.test(copy)) return "low substance: " + reason;
  }
  if (LENGTH_META.test(copy) && !substantive) return "low substance: describes the document's length";
  const x = String(xCopy || "").trim();
  if (x) {
    const sentences = sentenceCount(x);
    if (sentences <= 1 && x.length < X_MIN_ONE_LINE_CHARS) {
      return "low substance: bare one-line headline stub";
    }
    if (title && sentences <= 1) {
      const xWords = words(x);
      const tWords = new Set(words(cleanTitle(title)));
      if (xWords.length > 0 && xWords.filter((w) => tWords.has(w)).length / xWords.length >= 0.85 && x.length <= String(title).trim().length + 25) {
        return "low substance: X copy merely repeats the headline";
      }
    }
  }
  if (body && body.length < THIN_COPY_CHARS && !ACTION.test(title + " " + body) && !substantive) return "low substance: no action, decision, comparison or people/money figure";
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

// Robotic, filing-bot X copy: text about the document, the page or the website instead of the news,
// and machine dates. Checked on xCopy only. Each entry: [pattern, reason].
const ROBOTIC_PATTERNS = [
  [/\baccording to (?:the |its |their )?(?:[\w.'’-]+ ){0,4}?(?:website|web site|web ?page|site|portal|homepage)\b/i, "cites a website instead of the institution"],
  [/\b(?:is|are|was|were) (?:available |posted |published )?(?:on|at) (?:their|its|the) (?:website|site|web ?page)\b/i, "says where the document is hosted"],
  [/\b(?:issued|released|published|posted|put out) (?:a|an) (?:press release|news release|statement on its website)\b/i, "reports that a press release exists"],
  [/\bthe (?:message|release|document|notice|page|post|statement|report|guidance|announcement|filing) (?:notes|states|says|mentions|indicates|explains|reads)\b/i, "narrates what the document says instead of the news"],
  [/\b(?:it|this|the (?:document|manual|report|guidance)) (?:has|have|runs to|spans|contains|comprises) (?:\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:pages|chapters|sections|annexes)\b|\b\d+-(?:page|chapter) (?:document|manual|report)\b/i, "describes the document's length"],
  [/\b(?:provides|contains|offers|gives) (?:information|advice|guidance)\b|\bthis (?:document|guidance|page) (?:provides|covers|sets out)\b/i, "describes what a guide contains"],
  [/\b(?:was |were )?last updated(?: on)?\b|\b(?:was|were) updated on\b/i, "reports when a page was updated"],
  [/\b\d{4}-\d{2}-\d{2}\b/, "uses a machine date (YYYY-MM-DD) instead of a newsroom date"],
  [/\b(?:dated|is dated) \d{1,2} [A-Z][a-z]+ \d{4}\b/i, "reports the document's date instead of the news"],
  [/\bdocket number not provided\b|\bnot provided in (?:the )?source\b/i, "includes a drafting note"],
];

// Why xCopy reads like a filing bot rather than news, or null.
export function roboticCaptionReason(xCopy) {
  const text = String(xCopy ?? "").replace(/https?:\/\/\S+/g, " ");
  if (!text.trim()) return null;
  for (const [pattern, reason] of ROBOTIC_PATTERNS) if (pattern.test(text)) return reason;
  return null;
}

// Legislative-plumbing X copy (Josh, 2026-12-19: routine congress.gov bill stubs). Procedural
// tracking text instead of what the measure changes: latest action, presentation to the President,
// sponsor and introduction date, committee referral, calendar placement.
const PLUMBING_PATTERNS = [
  [/\bthe latest action (?:is|was|on|marks|taken)\b|\blatest action (?:is|was) (?:taken|the)\b|\bits latest action\b/i, "reports the bill's latest procedural action"],
  [/\bawaits? (?:the president(?:'|\u2019)s (?:action|signature|decision)|presidential action)\b/i, "reports that the bill awaits the President"],
  [/\b(?:was |were |has been |have been |is )?presented to the president\b|\bpresented the .{0,120} to the president\b/i, "reports that the bill was presented to the President"],
  [/\b(?:the end|marks the end) of congressional consideration\b/i, "reports the end of congressional consideration"],
  [/\b(?:was|were|is|been) (?:referred|sent) to the (?:committee|subcommittee|house committee|senate committee)\b|\breferred to the (?:committee|subcommittee) on\b/i, "reports a committee referral"],
  [/\bplaced on the (?:senate |house )?(?:legislative |union )?calendar\b/i, "reports a calendar placement"],
];
// "The bill was introduced by Rep. X on March 17" is plumbing when the caption never says what the
// measure does. A caption that states the change ("which would require agencies to ...") passes.
const INTRODUCED_BY = /\b(?:was|were) (?:introduced|sponsored) (?:by|in|on|to)\b|\b(?:sponsored|introduced) by (?:sen|rep|senator|representative|mr|ms|mrs)\b|\bthe bill was introduced\b|\b(?:senate|house(?: of representatives)?) introduced\b/i;
const STATES_CHANGE = /\b(?:would|will|requires?|prohibits?|bans?|expands?|raises?|lowers?|cuts?|creates?|establish(?:es)?|directs?|allows?|bars?|blocks?|sanctions?|authoriz\w*|extends? (?:protections|penalties)|imposes?|funds?|repeals?|restricts?|mandates?)\b/i;

// Why xCopy is legislative-plumbing filler, or null.
export function legislativePlumbingReason(xCopy) {
  const text = String(xCopy ?? "").replace(/https?:\/\/\S+/g, " ");
  if (!text.trim()) return null;
  for (const [pattern, reason] of PLUMBING_PATTERNS) if (pattern.test(text)) return reason;
  if (INTRODUCED_BY.test(text) && !STATES_CHANGE.test(text)) return "reports who introduced the bill without saying what it changes";
  return null;
}

// Empty document-existence meta-captions (Josh, 2026-12-20: "WikiLeaks, but not leaks").
// Rejects captions that merely announce a report, audit, filing, or order exists without stating a
// concrete buried finding (a dollar/people figure, violation, failure, penalty, or policy shift).
const DOC_EXISTENCE_PATTERNS = [
  /\b(?:released|published|issued|posted|filed|submitted|made public) (?:a|an|its|their|the|new) (?:new )?(?:report|audit|study|review|filing|order|notice|bulletin|document|assessment|memorandum|guidance) (?:on|about|regarding|concerning|examining|addressing|titled)\b/i,
  /^\s*(?:a|the) (?:new )?(?:report|audit|filing|order|document|study|review) (?:from|by|in|at) .{0,80}\b(?:examines|addresses|looks at|discusses|covers|reviews|highlights|shows that a|is available)\b/i,
  /\b(?:new|recent) (?:court )?(?:filing|filings|records?|documents?)(?:\s+(?:in|at|from)\s+[\w\s.-]{2,40})?\s+(?:show|reveal|indicate)s? (?:that )?(?:the )?(?:case|matter|agency|department) (?:is|was) (?:ongoing|under review|pending|being reviewed)\b/i,
];
const CONCRETE_FINDING_SIGNAL = /(?:[$£€]\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:million|billion|thousand|percent|%|years?|months?|people|workers|employees|inmates|borrowers|victims|contracts?|counts?|entities|banks?|firms?)\b|\b(?:fined|charged|indicted|sentenced|pleaded guilty|sanctioned|barred|banned|prohibits?|prohibited|blocked|seized|forfeited|awarded .{0,40} without competition|sole[- ]source|failed to|gaps? in|violated|unlawful|improper|misled|reprisal|unsealed|terminated|revoked|suspended|ordered .{0,40} to pay)\b)/i;

// Why xCopy is an empty document-existence announcement instead of a buried finding, or null.
export function documentExistenceReason(xCopy) {
  const text = String(xCopy ?? "").replace(/https?:\/\/\S+/g, " ").trim();
  if (!text) return null;
  for (const pattern of DOC_EXISTENCE_PATTERNS) {
    if (pattern.test(text) && !CONCRETE_FINDING_SIGNAL.test(text)) {
      return "announces that a document or report exists without stating a concrete buried finding";
    }
  }
  return null;
}
