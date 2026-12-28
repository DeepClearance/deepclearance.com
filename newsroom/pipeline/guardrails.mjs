import { materialityProblem } from "../lib/materiality.mjs";
import { slugMatchesHeadline } from "../lib/slugify.mjs";
import { checkPost, composePost } from "../lib/x-text.mjs";
import { isPrimaryUrl } from "./config.mjs";
import { isOriginalReportUrl } from "./original-report.mjs";
import { normalizeForQuote } from "./evidence.mjs";
import { fillerReason, homepageLinkIn, substanceReason, isPlaceholderTitle, sentenceCount, unexplainedAcronyms, X_MAX_SENTENCES, roboticCaptionReason, legislativePlumbingReason, documentExistenceReason } from "./quality.mjs";
import { editorialReason, billSubstanceReason } from "./editorial.mjs";

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Returns { ok, reasons, claims } where claims carry source URL, fetch time and content hash.
export function checkDraft(draft, evidence, config) {
  const reasons = [];
  const bySource = new Map(evidence.flatMap((item) => [[item.url, item], [item.finalUrl, item]]));
  const claims = (Array.isArray(draft?.claims) ? draft.claims : []).map((claim) => {
    const item = bySource.get(claim?.sourceUrl);
    const quoteFound = Boolean(item?.text && claim?.quote && normalizeForQuote(claim.quote).length >= 12
      && normalizeForQuote(item.text).includes(normalizeForQuote(claim.quote)));
    return {
      claim: String(claim?.claim || "").slice(0, 1000), quote: String(claim?.quote || "").slice(0, 1000),
      sourceUrl: item?.finalUrl || String(claim?.sourceUrl || ""), fetchedAt: item?.fetchedAt || null,
      sha256: item?.sha256 || null, httpStatus: item?.status || null,
      primary: Boolean(item?.ok) && isPrimaryUrl(item?.finalUrl || "", config.primaryDomains),
      // A verified original news report attached to a linkless X lead. Allowed as the cited source,
      // recorded separately from primary records.
      ...(draft?.originalReportOutlet ? { originalReport: Boolean(item?.ok && !isPrimaryUrl(item?.finalUrl || "", config.primaryDomains)
        && isOriginalReportUrl(item?.finalUrl || "")) } : {}),
      quoteFound,
    };
  });
  if (!claims.length) reasons.push("No claims.");
  claims.forEach((claim, index) => {
    if (!claim.primary && !claim.originalReport) reasons.push(`Claim ${index + 1} has no fetched primary source.`);
    if (!claim.quoteFound) reasons.push(`Claim ${index + 1} quote is not in the fetched source.`);
  });
  evidence.forEach((item, index) => {
    if (!item?.ok) reasons.push(`Source ${index + 1} fetch failed.`);
    if (!String(item?.text || "").trim()) reasons.push(`Source ${index + 1} text is empty.`);
  });
  const slug = String(draft?.slug || "");
  if (!slugPattern.test(slug) || slug.length > 100) reasons.push("Invalid slug.");
  if (String(draft?.title || "").includes("Dpartment")) reasons.push("The headline contains Dpartment.");
  if (draft?.title && slug && !slugMatchesHeadline(slug, draft.title)) {
    reasons.push("The slug does not match the headline.");
  }
  const materiality = materialityProblem(draft);
  if (materiality) reasons.push(materiality);
  for (const field of ["title", "summary", "xCopy"]) if (!draft?.[field]) reasons.push(`Missing ${field}.`);
  if (draft?.title && isPlaceholderTitle(draft.title)) reasons.push("Placeholder title.");
  const filler = fillerReason({ url: claims.find((claim) => claim.primary)?.sourceUrl || "", title: draft?.title, summary: draft?.summary });
  if (filler) reasons.push("Filler: " + filler + ".");
  const thin = substanceReason({ ...draft, url: claims.find((claim) => claim.primary)?.sourceUrl || "",
    leadTitle: draft?.leadTitle, govukFormat: draft?.govukFormat, govukFirstPublishedAt: draft?.govukFirstPublishedAt, fetchedAt: draft?.fetchedAt });
  if (thin && !filler) reasons.push("Low substance: " + thin + ".");
  // Editorial beat gate and metadata-only bill stubs (2026-12-19). The lead's feed summary and the
  // fetched source text (with the CRS summary for bills) are both considered.
  const primaryUrl = claims.find((claim) => claim.primary)?.sourceUrl || "";
  const sourceText = evidence.map((item) => item?.text || "").join("\n");
  const sourceId = draft?.sourceId || "";
  const editorial = editorialReason({ sourceId, url: primaryUrl || draft?.leadUrl || "", title: [draft?.leadTitle, draft?.title].filter(Boolean).join(" "),
    summary: draft?.leadSummary || "", text: sourceText });
  if (editorial) reasons.push("Editorial gate: " + editorial.code + ": " + editorial.reason + ".");
  const stub = billSubstanceReason({ sourceId, url: primaryUrl || draft?.leadUrl || "", sourceText });
  if (stub) reasons.push("Editorial gate: " + stub.code + ": " + stub.reason + ".");
  const plumbing = legislativePlumbingReason(draft?.xCopy);
  if (plumbing) reasons.push("Legislative-plumbing X copy: " + plumbing + ".");
  const robotic = roboticCaptionReason(draft?.xCopy);
  if (robotic) reasons.push("Robotic X copy: " + robotic + ".");
  const docExist = documentExistenceReason(draft?.xCopy);
  if (docExist) reasons.push("Document-existence X copy: " + docExist + ".");
  if ((draft?.leadKind === "wire_tip" || draft?.sourceRole === "wire_tip") && !primaryUrl) {
    reasons.push("Unresolved wire tip: wire-only claim has no verified primary record.");
  }
  if (draft?.originalReportOutlet) {
    const outlet = String(draft.originalReportOutlet).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(outlet, "i").test(String(draft?.xCopy || ""))) {
      reasons.push(`Original-report source must be attributed in the X copy (${draft.originalReportOutlet}).`);
    }
    if (!claims.some((claim) => claim.originalReport || claim.primary)) {
      reasons.push("No verified source link.");
    }
  }
  if (homepageLinkIn(draft?.xCopy)) reasons.push("X copy links to a site homepage, not the source.");
  // Posting Guidance (2026-12-17): at most three sentences, ordinary language, link only at the end.
  if (draft?.xCopy && sentenceCount(draft.xCopy) > X_MAX_SENTENCES) reasons.push(`X copy is over ${X_MAX_SENTENCES} sentences.`);
  const acronyms = unexplainedAcronyms(draft?.xCopy);
  if (acronyms.length) reasons.push(`X copy uses an acronym without a plain description: ${acronyms.join(", ")}.`);
  if (/https?:\/\//i.test(String(draft?.xCopy || ""))) reasons.push("X copy contains a link; the dispatch link is added at the end.");
  if (!Array.isArray(draft?.paragraphs) || !draft.paragraphs.length) reasons.push("Missing article text.");
  const everything = [draft?.title, draft?.summary, draft?.xCopy, ...(draft?.paragraphs || [])].join("\n").toLowerCase();
  for (const term of config.blocklist) if (everything.includes(term.toLowerCase())) reasons.push(`Blocked term: ${term}`);
  if (draft?.slug && !checkPost(composePost(draft.xCopy, `https://deepclearance.com/dispatches/${draft.slug}/`)).ok) {
    reasons.push("X copy is over 280 weighted characters with the link.");
  }
  return { ok: reasons.length === 0, reasons, claims };
}
