// Editorial beat and newsworthiness gate (Josh, 2026-12-19 13:06 Paramaribo: "Seriously, we really
// need to improve what gets posted."). On Dec. 19 all 15 posts on @deepclearance were legislative
// tracking stubs from congress.gov and govinfo feeds: bill title, sponsor, and procedural status.
//
// Three deterministic checks, used at intake, before drafting, in the draft checks, and again before
// auto-publish:
//   1. editorialReason: legislative items must be on the Deep Clearance beat and must not be local,
//      ceremonial, land, or naming measures; routine introductions are dropped.
//   2. billSubstanceReason: a legislative item needs the bill's provisions (its CRS summary or the
//      bill text), not just title, sponsor and latest action.
//   3. sourceCapReason: a rolling 24-hour cap per source, stricter for legislative feeds, so one feed
//      cannot fill the timeline.
// Caption plumbing ("The latest action is ...") is rejected in quality.mjs (legislativePlumbingReason).

const host = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
const path = (url) => { try { return decodeURIComponent(new URL(url).pathname); } catch { return ""; } };

const LEGISLATIVE_SOURCE = /^(?:congress-|govinfo-)/i;
const BILL_VERSION = /\((IH|IS|RH|RS|RFS|RFH|EH|ES|ENR|EAS|EAH|PCS|CPS|RDS|RTS|ATH|ATS|PP|PL)\)/i;

export function isLegislative({ sourceId = "", url = "" } = {}) {
  if (LEGISLATIVE_SOURCE.test(String(sourceId || ""))) return true;
  const h = host(url);
  if (h === "congress.gov" || h === "www.congress.gov") return true;
  return (h === "govinfo.gov" || h === "www.govinfo.gov") && /\/(?:BILLS|PLAW)-/i.test(path(url));
}

// The bill a congress.gov or govinfo URL refers to: { congress, type, number }, or null.
const SLUGS = {
  "house-bill": "hr", "senate-bill": "s", "house-joint-resolution": "hjres", "senate-joint-resolution": "sjres",
  "house-concurrent-resolution": "hconres", "senate-concurrent-resolution": "sconres",
  "house-resolution": "hres", "senate-resolution": "sres",
};
export function billRef(url) {
  const h = host(url);
  const p = path(url);
  if (h === "congress.gov" || h === "www.congress.gov") {
    const m = p.match(/^\/bill\/(\d+)(?:st|nd|rd|th)-congress\/([a-z-]+)\/(\d+)/i);
    const type = m && SLUGS[m[2].toLowerCase()];
    return type ? { congress: m[1], type, number: m[3] } : null;
  }
  if (h === "govinfo.gov" || h === "www.govinfo.gov") {
    const m = p.match(/\/BILLS-(\d+)(hr|s|hjres|sjres|hconres|sconres|hres|sres)(\d+)[a-z]*\b/i);
    return m ? { congress: m[1], type: m[2].toLowerCase(), number: m[3] } : null;
  }
  return null;
}

// Low-value, local, ceremonial or commemorative measures. Dropped whatever the feed.
const LOW_VALUE = [
  [/\b(?:national |state |historical )?parks?\b|\bmonuments?\b|\btrails?\b|\bwilderness\b|\bwild(?:erness)? and scenic\b|\bscenic river|\bconservation (?:area|fund)\b|\b(?:recreation|management) area\b|\bbattlefields?\b|\bhistoric(?:al)? sites?\b|\bheritage area\b/i, "parks, lands or historic sites"],
  [/\bbuffalo\b|\bbison\b|\bwildlife refuge\b|\bhatchery\b|\bwaterfowl\b/i, "wildlife"],
  [/\btrust lands?\b|\bland (?:conveyance|transfer|exchange|acquisition)s?\b|\bconvey(?:ance)? (?:of )?(?:certain )?(?:federal |public )?land\b|\bpublic lands?\b|\bto take .{0,40} land into trust\b|\bforest\b/i, "land transfer"],
  [/\bfarm,? food,? and national security act\b|\bfarm bill\b/i, "farm bill"],
  [/\bpost office\b|\bpostal service\b.{0,80}\bdesignate\b|\bdesignate\b.{0,80}\b(?:post office|facility|building|courthouse|clinic|department of veterans affairs)\b|\bto name\b.{0,60}\b(?:building|facility|courthouse|post office|clinic)\b/i, "facility naming"],
  [/\bcommemorat\w*|\bcongressional gold medal\b|\bcoin\b|\bpostage stamp\b|\bmemorial\b|\banniversary\b|\brecognizing\b|\bin recognition of\b|\bcelebrating\b|\bhonoring\b|\bexpressing (?:support|the sense)\b|\bnational .{0,30} (?:day|week|month)\b|\bawareness\b/i, "commemorative or ceremonial"],
];

// The Deep Clearance beat: high-signal primary-source stories only.
const BEAT = [
  [/\bnational security\b|\bdefen[cs]e\b|\bpentagon\b|\bmilitary\b|\barmed forces\b|\bdepartment of war\b|\bwar powers\b|\bweapons?\b|\bnuclear\b|\bmissile\b|\bterrorism\b|\bcounterterror\w*|\bterrorist\b/i, "national security and defense"],
  [/\bintelligence\b|\bFISA\b|\bforeign intelligence surveillance\b|\bdeclassif\w*|\bFOIA\b|\bfreedom of information\b|\bclassified\b/i, "intelligence and declassification"],
  [/\bsanction\w*|\bexport controls?\b|\bOFAC\b|\basset freez\w*|\bforced organ harvesting\b|\bforced labor\b/i, "sanctions and export controls"],
  [/\bwhistleblow\w*/i, "whistleblower"],
  [/\bsurveillance\b|\bcivil liberties\b|\bconstitutional rights?\b|\bfirst amendment\b|\bfourth amendment\b|\bprivacy\b|\bdue process\b/i, "surveillance and civil liberties"],
  [/\binspector general\b|\boversight\b|\bsettlement agreement information database\b|\bpublic database of all criminal\b/i, "oversight and transparency"],
  [/\bfederal reserve\b|\bcentral bank\b|\bmonetary policy\b|\binterest rates?\b|\bdigital dollar\b|\bCBDC\b|\bcurrency\b|\bdebt limit\b|\bappropriations?\b|\bstablecoins?\b|\bdigital assets?\b|\bcrypto\w*/i, "monetary and fiscal power"],
  [/\bantitrust\b|\bsecurities\b|\bcommodit(?:y|ies) futures\b|\bbank secrecy\b|\bmoney laundering\b/i, "financial enforcement"],
  [/\bcyber\w*|\bcritical infrastructure\b/i, "cybersecurity"],
  [/\btreat(?:y|ies)\b|\bforeign aid\b|\bauthoriz\w+ (?:the )?use of military force\b|\bemergency powers\b|\bnational emergenc\w*/i, "geopolitics and emergency powers"],
];

const lowValue = (text) => LOW_VALUE.find(([pattern]) => pattern.test(text))?.[1] || null;
const beatMatch = (text) => BEAT.find(([pattern]) => pattern.test(text))?.[1] || null;

// Routine introductions: a bill version code for an introduced text, or a latest action that is only
// an introduction or a committee referral.
const INTRODUCED_VERSION = /\((?:IH|IS)\)|\/BILLS-\d+(?:hr|s|hjres|sjres)\d+(?:ih|is)(?![a-z])/i;
const ROUTINE_ACTION = /^(?:introduced in (?:house|senate)|referred to (?:the )?(?:house |senate )?(?:committee|subcommittee)|read twice and referred)/i;

// Why a lead, draft or article fails the editorial beat gate, or null. Only legislative items need a
// positive beat match; other primary sources are judged on the low-value list alone.
// text: any further source text (feed summary, CRS summary) available at this stage.
export function editorialReason({ sourceId = "", url = "", title = "", summary = "", text = "", latestAction = "", requireBeat = true } = {}) {
  const headline = [title, summary].filter(Boolean).join("\n");
  const legislative = isLegislative({ sourceId, url });
  const low = lowValue(headline) || (legislative && text ? lowValue(String(text).slice(0, 4000)) : null);
  if (low) return { code: "off_beat_low_value", reason: "off-beat: " + low };
  if (!legislative) return null;
  if (INTRODUCED_VERSION.test(title) || INTRODUCED_VERSION.test(path(url).replace(/-/g, " "))) {
    return { code: "routine_introduction", reason: "routine bill introduction (introduced text)" };
  }
  const action = String(latestAction || "").trim() || (String(text).match(/Latest action \([^)]*\):\s*([^.]*(?:\.[^.]*)??)\.(?:\s|$)/i)?.[1] ?? "");
  if (action && ROUTINE_ACTION.test(action.trim())) return { code: "routine_introduction", reason: "routine step: " + action.trim() };
  if (/\breauthorization\b|\btechnical corrections?\b/i.test(title)
    && !/\b(?:national defen[cs]e authorization|intelligence authorization|FISA|foreign intelligence surveillance)\b/i.test(title)) {
    return { code: "routine_reauthorization", reason: "routine reauthorization or technical correction" };
  }
  const beat = beatMatch(headline) || (text ? beatMatch(String(text).slice(0, 6000)) : null);
  // Intake sees only the feed title, which can be a bare name ("The James T. Woods Act"). The beat
  // match is then made after the source and its CRS summary are fetched (requireBeat).
  if (!beat && requireBeat) return { code: "off_beat_legislative", reason: "legislative item with no Deep Clearance beat signal" };
  return null;
}

// A legislative item carries its provisions when the source text has the CRS summary or the bill
// text. Metadata is the bill number, title, sponsor, dates, policy area and latest action.
export const CRS_MARKER = "CRS summary";
const BILL_TEXT_MARKER = /\bSECTION 1\.|\bSEC\. 2\.|\bBe it enacted by the Senate and House of Representatives\b/i;

export function hasBillProvisions(text) {
  const value = String(text || "");
  return value.includes(CRS_MARKER + ":") || BILL_TEXT_MARKER.test(value);
}

export function billSubstanceReason({ sourceId = "", url = "", sourceText = "" } = {}) {
  if (!isLegislative({ sourceId, url })) return null;
  if (hasBillProvisions(sourceText)) return null;
  return { code: "metadata_only_bill_stub", reason: "metadata-only bill stub: no CRS summary or bill provisions in the source" };
}

// Rolling 24-hour caps on what one source puts on the site. Legislative feeds share one cap.
export const LEGISLATIVE_CAP_PER_DAY = 2;
export const SOURCE_CAP_PER_DAY = 4;
const PUBLISHED = ["published", "published_manual", "posted"];

export function capGroup(sourceId, url = "") {
  if (isLegislative({ sourceId, url })) return "legislative";
  return String(sourceId || host(url) || "unknown");
}

export function capFor(group, cadence = {}) {
  if (group === "legislative") return Number(cadence.legislativePostsPerDay ?? LEGISLATIVE_CAP_PER_DAY);
  const perSource = cadence.sourcePostsPerDay || {};
  return Number(perSource[group] ?? cadence.maxPostsPerSourcePerDay ?? SOURCE_CAP_PER_DAY);
}

// Published items per cap group in the 24 hours before now.
export async function publishedByGroup(env, now) {
  const { results } = await env.DB.prepare(
    "SELECT p.payload, l.source_id, l.url FROM pipeline_items p LEFT JOIN leads l ON l.id = p.lead_id "
    + "WHERE p.status IN ('published','published_manual','posted') AND p.updated_at >= ?",
  ).bind(new Date(now - 86400_000).toISOString()).all();
  const counts = new Map();
  for (const row of results) {
    let article = {};
    try { article = JSON.parse(row.payload); } catch { /* unreadable payload */ }
    const sourceId = row.source_id || article.pipeline?.sourceId || "";
    const url = row.url || article.pipeline?.leadUrl || article.sources?.[0]?.url || "";
    // Items published by an editor by hand and not from the pipeline have no feed; they are not capped.
    if (!sourceId && !isLegislative({ url })) continue;
    const group = capGroup(sourceId, url);
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  return counts;
}

export function sourceCapReason({ sourceId = "", url = "" } = {}, counts, cadence = {}) {
  const group = capGroup(sourceId, url);
  const cap = capFor(group, cadence);
  const used = counts.get(group) || 0;
  if (used < cap) return null;
  return { code: "source_burst_cap", reason: "source cap: " + group + " already has " + used + " of " + cap + " in 24 hours" };
}

export { PUBLISHED };

// Stakes / conflict / surprise scorer (Josh, 2026-12-20: "WikiLeaks, but not leaks" — score every
// candidate on concrete stakes and skip low-scoring slots rather than filling them with routine filings).
export const DEFAULT_STAKES_THRESHOLD = 4;

const BURIED_RECORD_SOURCE_RE = /^(?:doj-oig|gao-reports|courtlistener-|ofac-sanctions|bis-export-controls|usaspending-sole-source|cftc-enforcement|fed-enforcement|fincen-actions|occ-bulletins|sec-litigation|federal-register-significant)/i;
const BURIED_RECORD_HOST_RE = /(?:^|\.)(?:oig\.justice\.gov|gao\.gov|usaspending\.gov|fara\.gov|courtlistener\.com)$/i;

export function isBuriedRecordSource({ sourceId = "", tier = "", url = "" } = {}) {
  if (String(tier || "").toLowerCase() === "buried_record") return true;
  if (BURIED_RECORD_SOURCE_RE.test(String(sourceId || ""))) return true;
  return BURIED_RECORD_HOST_RE.test(host(url));
}

const NAMED_ACTOR_RE = /\b(?:President|White House|Congress|Senate|House|Air Force|Navy|Army|Marine Corps|United States v\.|Department of|Office of the Inspector General|Inspector General|Securities and Exchange Commission|Commodity Futures Trading Commission|Federal Reserve|Federal Trade Commission|Treasury|OFAC|FinCEN|GAO|DOJ|FBI|CIA|DHS|SEC|CFTC|FTC|OCC|CFPB|EPA|FDA|IRS|Pentagon|Supreme Court|District Court|Circuit Court|European Commission|Bank of England|Ministry of Defen[cs]e|Inc\.|Corp\.|Corporation|LLC|LLP|PLLC|Ltd\.|Bank|Holdings|Group|Authority|Commission|Bureau)\b/;
const STRONG_CONFLICT_RE = /\b(?:veto(?:ed|es|ing)?|arrest(?:ed|s)?|bomber|bombing|terror\w*|prosecut\w*|whistleblow\w*|reprisal|retaliat\w*|misconduct|fraud\w*|waste|abuse|unseal\w*|indict\w*|sentenc\w*|plead(?:ed|s)? guilty|convict\w*|charged|charging|misleading investors|enforcement action|cease[- ]and[- ]desist|consent order|civil money penalty|penalt(?:y|ies)|fined?|sanction\w*|OFAC|SDN|Specially Designated Nationals|special measure|money laundering|export control\w*|entity list|sole[- ]source|not competed|no[- ]bid|debar\w*|subpoena\w*|contempt|injunction|seiz(?:ed|ure)|forfeiture|prohibiting|violation\w*|unlawful|improper|audit finding|security failure|breach|espionage|surveillance|FISA|FOIA|Freedom of Information)\b/i;
const MODERATE_ACTION_RE = /\b(?:sued|sues|lawsuit|complaint|settlement|investigation|audit|inspection|oversight|enforcement|order|final rule|ruling|decision|directive|waiver|override|veto|tariff|embargo|freeze|probe|review)\b/i;
const SCALE_FIGURE_RE = /(?:[$£€]\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:thousand|million|billion|trillion|bn|b|m|k)\b)?)|(?:\b\d[\d,]*(?:\.\d+)?(?:\s?(?:thousand|million|billion|trillion))?\s+(?:dollars|pounds|euros|people|persons|workers|employees|inmates|prisoners|patients|veterans|investors|customers|borrowers|victims|troops|soldiers|years?\s+in\s+prison|counts?)\b)/i;
const POWER_RIGHTS_RE = /\b(?:transparency|epstein|veto(?:ed|es)?|national security|classified|declassif\w*|constitutional|civil liberties|first amendment|fourth amendment|war powers|emergency powers|military|nuclear|missile|cyber\w*|critical infrastructure|sanctions|export controls|money laundering|whistleblower protections|monetary policy|interest rates|federal reserve|bank failure|systemic risk|antitrust|monopoly|prohibit\w*\s+the\s+transmittal|foreign agent|FARA)\b/i;
const SURPRISE_ANOMALY_RE = /\b(?:gaps?|not fully addressed|failed to|failure to|without competition|sole[- ]source|no[- ]bid|unsealed|undisclosed|secret|conceal\w*|bypass\w*|unauthoriz\w*|overrid\w*|first[- ]ever|record|unprecedented|lacked|missing|omitted|misled|misleading|falsif\w*|fabricat\w*|cover[- ]up|reprisal|banned|barred|prohibit\w*|waiver|exemption)\b/i;
const ROUTINE_PROCEDURAL_RE = /\b(?:sunshine act meeting|notice of (?:public )?meeting|advisory committee meeting|comment period extended|extension of comment period|information collection|paperwork reduction act|agency information collection activities|routine personnel|appoints? .{0,40} as (?:director|chief|chair|member)|remarks by|speech by|testimony calendar|schedule of (?:upcoming )?meetings|hearing notice|request for nominations|technical correction|typographical error|agenda for)\b/i;

export function scoreStakes(item = {}, { threshold = DEFAULT_STAKES_THRESHOLD } = {}) {
  const combined = [item.title, item.summary, String(item.text || "").slice(0, 8000)].filter(Boolean).join("\n");
  const signals = [];
  const penalties = [];
  let score = 0;

  if (NAMED_ACTOR_RE.test(combined)) {
    score += 1;
    signals.push("named_actor(+1)");
  }
  if (STRONG_CONFLICT_RE.test(combined)) {
    score += 2;
    signals.push("conflict_or_enforcement(+2)");
  } else if (MODERATE_ACTION_RE.test(combined)) {
    score += 1;
    signals.push("institutional_action(+1)");
  }
  if (SCALE_FIGURE_RE.test(combined)) {
    score += 2;
    signals.push("concrete_scale(+2)");
  } else if (POWER_RIGHTS_RE.test(combined)) {
    score += 1;
    signals.push("power_or_rights(+1)");
  }
  if (SURPRISE_ANOMALY_RE.test(combined)) {
    score += 1;
    signals.push("surprise_or_anomaly(+1)");
  }
  if (isBuriedRecordSource({ sourceId: item.sourceId, tier: item.tier, url: item.url })) {
    score += 2;
    signals.push("buried_record_mine(+2)");
  }
  if (ROUTINE_PROCEDURAL_RE.test(combined)) {
    score -= 3;
    penalties.push("routine_or_procedural(-3)");
  }
  if (item.text && isLegislative({ sourceId: item.sourceId, url: item.url }) && !hasBillProvisions(item.text)) {
    score -= 2;
    penalties.push("metadata_only_bill(-2)");
  }

  const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_STAKES_THRESHOLD;
  const pass = score >= limit;
  const reason = pass
    ? `stakes ${score}/${limit}: ${signals.join(", ") || "pass"}`
    : `low stakes (${score}/${limit}): ${[...signals, ...penalties].join(", ") || "no high-stakes signals"}`;

  return { score, threshold: limit, pass, signals, penalties, reason };
}

export function stakesReason(item = {}, cadence = {}) {
  const threshold = Number(cadence?.minStakesScore ?? DEFAULT_STAKES_THRESHOLD);
  const result = scoreStakes(item, { threshold });
  if (result.pass) return null;
  return { code: "low_stakes", ...result };
}
