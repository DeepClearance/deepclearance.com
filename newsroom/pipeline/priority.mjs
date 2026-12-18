import { similarity } from "./dedup.mjs";

// Reach order from the Deep Clearance Posting Guidance (Josh, 2026-12-17,
// brands/deep-clearance-posting-guidance.md). Tier 1 posts first; ties go to the item with a stated
// figure for people or money, then to the newest.
//   1 correction of a claim already circulating (plus its scale when the document states one)
//   2 scale-first extraction: a stated number of people or sum of money
//   3 short multi-document pattern
//   4 the remaining single-document moves
export const MOVES = ["correction", "scale", "pattern", "resource_gap", "language_shift", "missing_calculation", "competing_statements", "narrower_record"];

const NUMBER = String.raw`\d[\d,]*(?:\.\d+)?`;
const SPELLED = "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|hundred)";
const MAGNITUDE = "(?:\\s?(?:thousand|million|billion|trillion|bn|b|m|k)\\b)?";
const MONEY = new RegExp("(?:[$£€]\\s?" + NUMBER + MAGNITUDE + ")|(?:\\b" + NUMBER + MAGNITUDE + "\\s(?:dollars|pounds|euros|USD|GBP|EUR)\\b)", "i");
const PEOPLE_NOUNS = "people|persons|residents|civilians|children|adults|women|men|families|households|workers|employees|staff|"
  + "patients|veterans|students|pupils|investors|clients|customers|victims|refugees|migrants|voters|members|"
  + "taxpayers|borrowers|consumers|users|inmates|prisoners|soldiers|troops|personnel|officers|peacekeepers|"
  + "deaths|dead|killed|injured|casualties|displaced|homes|jobs|loans|mortgages|accounts";
const PEOPLE = new RegExp("(?:\\b" + NUMBER + "|\\b" + SPELLED + ")(?:\\s(?:thousand|million|billion))?\\s(?:[a-z-]+\\s)?(?:" + PEOPLE_NOUNS + ")\\b", "i");

// The first stated figure for people or money in the text, or null. Percentages and dates alone
// are not scale: the guidance asks for a number of people or a sum of money.
export function scaleFigure(text) {
  const value = String(text ?? "");
  return value.match(MONEY)?.[0] || value.match(PEOPLE)?.[0] || null;
}

const time = (value) => Date.parse(value || "") || 0;

// Leads are ranked before drafting from what the lead itself shows. A lead from an X lead account is
// a claim already circulating; two fresh leads from one source on the same subject are a pattern.
export function leadPriority(lead, pool = []) {
  const scale = scaleFigure([lead.title, lead.summary].filter(Boolean).join(" "));
  const circulating = lead.kind === "x";
  const pattern = pool.some((other) => other.id !== lead.id && other.source_id === lead.source_id
    && similarity(other.title, lead.title) >= 0.3);
  const tier = circulating ? 1 : scale ? 2 : pattern ? 3 : 4;
  return { tier, scale, circulating, pattern };
}

// A draft's priority, stored in its payload so the ranking is auditable. The model reports its move and
// whether it corrects the circulating claim; the tier is decided here: a correction counts only when
// the lead really was a circulating claim, scale only when the X copy states the figure, and a
// pattern only when the claims cite two or more primary documents.
export function draftPriority(draft, lead = {}, claims = []) {
  const scale = scaleFigure(draft?.xCopy);
  const correction = (lead?.kind === "x" || lead?.kind === "claim") && draft?.correctsCirculatingClaim === true;
  const documents = new Set((claims || []).filter((claim) => claim.primary).map((claim) => claim.sourceUrl)).size;
  const pattern = documents >= 2;
  const tier = correction ? 1 : scale ? 2 : pattern ? 3 : 4;
  const derived = correction ? "correction" : scale ? "scale" : pattern ? "pattern" : "narrower_record";
  return { tier, move: MOVES.includes(draft?.move) ? draft.move : derived, scale, correction, documents };
}

// Lower tier first, then items that state a figure, then newest. Array.sort is stable.
export function byPriority(a, b) {
  return a.priority.tier - b.priority.tier || Number(Boolean(b.priority.scale)) - Number(Boolean(a.priority.scale)) || b.at - a.at;
}

export function rankLeads(leads) {
  return leads.map((lead) => ({ lead, priority: leadPriority(lead, leads), at: time(lead.published_at) || time(lead.seen_at) || lead.id || 0 }))
    .sort(byPriority).map((entry) => entry.lead);
}
