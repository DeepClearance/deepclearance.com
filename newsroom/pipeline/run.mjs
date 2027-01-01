import { deployment } from "../lib/deploy.mjs";
import * as ledger from "../lib/ledger.mjs";
import { dispatchScheduled, editionIsLive, latestPublished, sendPost } from "../lib/x-publish.mjs";
import { publishProblem } from "../lib/editions.mjs";
import { attachGeneratedCard } from "./cards.mjs";
import { isPrimaryUrl, loadConfig, postingMode } from "./config.mjs";
import { duplicateOf, storeLead } from "./dedup.mjs";
import { draftFromEvidence, modelSkipReason } from "./draft.mjs";
import { fetchEvidence } from "./evidence.mjs";
import { fetchFeed } from "./feeds.mjs";
import { checkDraft } from "./guardrails.mjs";
import { llmConfigured } from "./llm.mjs";
import { chooseSlug, cleanTitle, fillerReason, govukReferenceReason, isPlaceholderTitle, substanceReason, legislativePlumbingReason, documentExistenceReason } from "./quality.mjs";
import { editorialReason, billSubstanceReason, publishedByGroup, sourceCapReason, hasBillProvisions, isLegislative, scoreStakes, stakesReason } from "./editorial.mjs";
import { byPriority, draftPriority, rankLeads } from "./priority.mjs";
import { gate, killSwitchOn } from "./scheduler.mjs";
import { settingsStore } from "./settings.mjs";
import { originalReportOutlet, readLeadAccounts, rssEvidenceText } from "./x-leads.mjs";
import { isOriginalReportUrl } from "./original-report.mjs";

const PIPELINE_ACTOR = { actor: "pipeline", actorMethod: "cron" };
const paramariboDate = (ms) => new Date(ms - 3 * 3600_000).toISOString().slice(0, 10);

// 1. Monitor: every configured feed, plus one lead account per run (round robin) when X_BEARER_TOKEN is set.
export async function monitor(env, now) {
  const config = loadConfig(env);
  const settings = settingsStore(env);
  const report = { feeds: 0, feedErrors: [], newLeads: 0, filler: 0 };
  const candidates = [];
  // Round robin: at most feedsPerRun feeds per run (default 12), so a long source list stays within the
  // Worker's per-run fetch budget. Every feed is still read every ceil(sources / feedsPerRun) runs.
  const perRun = Math.max(1, Number(config.cadence.feedsPerRun) || 12);
  let batch = config.sources;
  if (config.sources.length > perRun) {
    const start = Number(await settings.get("feed_turn") || 0) % config.sources.length;
    batch = Array.from({ length: perRun }, (_, i) => config.sources[(start + i) % config.sources.length]);
    await settings.set("feed_turn", (start + perRun) % config.sources.length);
  }
  for (const source of batch) {
    if (source.role === "wire_tip") continue;
    try {
      for (const item of await fetchFeed(source)) candidates.push({ ...item, sourceId: source.id, kind: "feed", tier: source.tier || "" });
      report.feeds++;
    } catch (error) { report.feedErrors.push(`${source.id}: ${error.message}`); }
  }
  if (config.leadAccounts.length) {
    const turn = Number(await settings.get("x_lead_turn") || 0) % config.leadAccounts.length;
    await settings.set("x_lead_turn", turn + 1);
    candidates.push(...await readLeadAccounts(env, [config.leadAccounts[turn]], config.primaryDomains, settings, { maxResolve: config.cadence.xLeadResolvePerRun }).catch(() => []));
  }
  const maxAge = now - config.cadence.leadMaxAgeHours * 3600_000;
  for (const lead of candidates) {
    if (lead.publishedAt && Date.parse(lead.publishedAt) < maxAge) continue;
    // An original news report attached to a linkless X lead (marked in summary) is an allowed source,
    // but it is never treated as a primary record.
    const originalReport = lead.kind === "x" && originalReportOutlet(lead.summary) && isOriginalReportUrl(lead.url);
    if (!isPrimaryUrl(lead.url, config.primaryDomains) && !originalReport) continue;
    // Routine notices (stats calendars, pre-release lists, firing times, transparency returns) and
    // homepage-only links never become leads.
    if (fillerReason(lead)) { report.filler++; continue; }
    // Editorial beat gate: off-beat, local, ceremonial and routine legislative items never become leads.
    if (editorialReason({ sourceId: lead.sourceId, url: lead.url, title: lead.title, summary: lead.summary, requireBeat: false })) {
      report.offBeat = (report.offBeat || 0) + 1;
      continue;
    }
    if (await storeLead(env, lead, now)) report.newLeads++;
  }
  return report;
}

async function uniqueSlug(env, slug) {
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? slug : `${slug.slice(0, 95)}-${n}`;
    const taken = await env.DB.prepare("SELECT 1 FROM editions WHERE slug = ? UNION SELECT 1 FROM pipeline_items WHERE slug = ? LIMIT 1")
      .bind(candidate, candidate).first();
    if (!taken) return candidate;
  }
  throw new Error("No free slug.");
}

// 2. Draft: at most draftsPerRun fresh leads, ranked by the Posting Guidance reach order (priority.mjs),
// newest first within a tier. Leads first seen more than leadMaxAgeHours ago are not drafted.
// No LLM key means no drafts.
export async function draftLeads(env, now) {
  if (!llmConfigured(env)) return { drafted: 0, blocked: 0, skipped: "no LLM configured" };
  const config = loadConfig(env);
  const { results: pool } = await env.DB.prepare("SELECT * FROM leads WHERE status = 'new' AND seen_at >= ? ORDER BY id DESC LIMIT 100")
    .bind(new Date(now - config.cadence.leadMaxAgeHours * 3600_000).toISOString()).all();
  // Rolling 24-hour source cap, applied before the per-run slice so a capped source does not use up
  // the run's drafting slots. Capped leads stay "new" and are drafted later if the window frees up
  // before they age out (leadMaxAgeHours).
  const publishedCounts = await publishedByGroup(env, now);
  const uncapped = [];
  let sourceCapped = 0;
  for (const lead of rankLeads(pool)) {
    if (sourceCapReason({ sourceId: lead.source_id, url: lead.url }, publishedCounts, config.cadence)) sourceCapped++;
    else uncapped.push(lead);
  }
  const results = uncapped.slice(0, config.cadence.draftsPerRun);
  const report = { drafted: 0, blocked: 0, failed: 0, filler: 0, ...(sourceCapped ? { sourceCapped } : {}) };
  for (const lead of results) {
    const mark = (status, reason = null) => env.DB.prepare("UPDATE leads SET status = ?, reason = ? WHERE id = ?").bind(status, reason, lead.id).run();
    try {
      // Leads stored before the filler filter existed are skipped here, before any model call.
      const leadFiller = fillerReason({ url: lead.url, title: lead.title, summary: lead.summary });
      if (leadFiller) { await mark("skipped", "filler: " + leadFiller); report.filler++; continue; }
      const leadEditorial = editorialReason({ sourceId: lead.source_id, url: lead.url, title: lead.title, summary: lead.summary, requireBeat: false });
      if (leadEditorial) { await mark("skipped", "editorial: " + leadEditorial.code + ": " + leadEditorial.reason); report.offBeat = (report.offBeat || 0) + 1; continue; }
      let evidence = [await fetchEvidence(lead.url, () => new Date(now), env)];
      // Bot-walled outlet: the lead carries the outlet's own RSS item text, verified at lookup time.
      // Use that text as the evidence, keeping the article URL as the cited source.
      const rssText = lead.kind === "x" && originalReportOutlet(lead.summary) ? rssEvidenceText(lead.summary) : null;
      if (rssText && isOriginalReportUrl(lead.url)) {
        evidence = [{ ok: true, url: lead.url, finalUrl: lead.url, status: evidence[0].status, fetchedAt: evidence[0].fetchedAt,
          sha256: evidence[0].sha256 || null, text: rssText, rssEvidence: true }];
      }
      if (!evidence[0].ok || !evidence[0].text) { await mark("skipped", evidence[0].unavailableReason || `source returned ${evidence[0].status}`); continue; }
      // GOV.UK guidance, forms, regulations and manuals, read from the page's own document type.
      const reference = govukReferenceReason({ url: evidence[0].finalUrl || lead.url, title: lead.title,
        govukFormat: evidence[0].govukFormat, govukFirstPublishedAt: evidence[0].govukFirstPublishedAt, fetchedAt: evidence[0].fetchedAt });
      if (reference) { await mark("skipped", "filler: " + reference); report.filler++; continue; }
      const sourceUrl = evidence[0].finalUrl || lead.url;
      const withText = editorialReason({ sourceId: lead.source_id, url: sourceUrl, title: lead.title, summary: lead.summary, text: evidence[0].text });
      if (withText) { await mark("skipped", "editorial: " + withText.code + ": " + withText.reason); report.offBeat = (report.offBeat || 0) + 1; continue; }
      const stub = billSubstanceReason({ sourceId: lead.source_id, url: sourceUrl, sourceText: evidence[0].text });
      if (stub) { await mark("skipped", "editorial: " + stub.code + ": " + stub.reason); report.metadataOnly = (report.metadataOnly || 0) + 1; continue; }
      const leadOriginalOutlet = lead.kind === "x" ? originalReportOutlet(lead.summary) : null;
      const sourceIsOriginalReport = Boolean(leadOriginalOutlet) && isOriginalReportUrl(sourceUrl);
      if (!isPrimaryUrl(sourceUrl, config.primaryDomains) && !sourceIsOriginalReport) {
        await mark("skipped", "editorial: unresolved_wire_tip: wire tip has no verified primary document");
        report.unresolvedWireTips = (report.unresolvedWireTips || 0) + 1;
        continue;
      }
      const stakesCheck = scoreStakes({ sourceId: lead.source_id, url: sourceUrl, title: lead.title, summary: lead.summary, text: evidence[0].text }, { threshold: config.cadence.minStakesScore });
      // X tips are exempt from the stakes filter; beat, source and draft checks still apply.
      if (lead.kind !== "x" && !stakesCheck.pass) {
        await mark("skipped", "editorial: low_stakes: " + stakesCheck.reason);
        report.lowStakes = (report.lowStakes || 0) + 1;
        continue;
      }
      const draft = await draftFromEvidence(env, lead, evidence);
      if (!draft) { await mark("skipped", "no LLM configured"); continue; }
      // The model may reject a page outright (manual, form, routine edit, zero-substance notice).
      // "skipped" is final: only leads with status 'new' are drafted, so it is never retried.
      const modelSkip = modelSkipReason(draft);
      if (modelSkip) { await mark("skipped", "model: not news: " + modelSkip); report.notNews = (report.notNews || 0) + 1; continue; }
      // The slug comes from the headline, not the model (see quality.mjs).
      draft.title = cleanTitle(draft.title);
      draft.slug = chooseSlug(draft.slug, draft.title);
      Object.assign(draft, { sourceId: lead.source_id, leadKind: lead.kind, leadUrl: lead.url, leadSummary: lead.summary, leadTitle: lead.title, originalReportOutlet: sourceIsOriginalReport ? leadOriginalOutlet : null, govukFormat: evidence[0].govukFormat, govukFirstPublishedAt: evidence[0].govukFirstPublishedAt,
        fetchedAt: evidence[0].fetchedAt });
      const check = checkDraft(draft, evidence, config);
      if (!draft.slug) { check.reasons.push("No usable slug from the title."); check.ok = false; }
      // Story-level dedupe on the drafted headline and the resolved source: the same story from a
      // second agency URL, a second part of one series, or a repeated generic headline.
      if (check.ok) {
        const dup = await duplicateOf(env, { title: draft.title, leadTitle: lead.title, url: evidence[0].finalUrl || lead.url }, now,
          { statuses: ["drafted", "published", "published_manual", "posted"] });
        if (dup) {
          check.ok = false;
          check.reasons.push("Duplicate: " + dup.reason + " as " + dup.slug + " (" + dup.status + ").");
          report.duplicates = (report.duplicates || 0) + 1;
        }
      }
      const slug = await uniqueSlug(env, check.ok ? draft.slug : `blocked-${lead.id}`);
      const article = {
        slug, title: String(draft.title).slice(0, 240), summary: String(draft.summary).slice(0, 500), date: paramariboDate(now),
        paragraphs: draft.paragraphs?.map((p) => String(p).slice(0, 12000)) || [],
        sources: [...new Map(check.claims.filter((c) => c.primary || c.originalReport).map((c) => {
          const item = evidence.find((row) => row.url === c.sourceUrl || row.finalUrl === c.sourceUrl);
          return [c.sourceUrl, { title: `${lead.source_id} · ${(c.fetchedAt || "").slice(0, 10)}`, url: c.sourceUrl, text: item?.text || "" }];
        })).values()],
        updates: [], xCopy: String(draft.xCopy || "").slice(0, 3000), draftXCopy: String(draft.xCopy || "").slice(0, 3000),
        claims: check.claims, limits: String(draft.limits || "").slice(0, 2000), image: null,
        priority: draftPriority(draft, lead, check.claims),
        pipeline: { leadId: lead.id, leadKind: lead.kind, leadUrl: lead.url, via: lead.via, sourceId: lead.source_id, billProvisions: hasBillProvisions(evidence[0].text), stakes: { score: stakesCheck.score, threshold: stakesCheck.threshold, signals: stakesCheck.signals }, draftedAt: new Date(now).toISOString(), model: `${env.LLM_PROVIDER}:${env.LLM_MODEL}` },
      };
      const cardWarning = check.ok ? await attachGeneratedCard(env, article) : null;
      const reasons = cardWarning ? [...check.reasons, cardWarning] : check.reasons;
      const stamp = new Date(now).toISOString();
      await env.DB.prepare("INSERT INTO pipeline_items (slug, lead_id, status, reasons, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(slug, lead.id, check.ok ? "drafted" : "blocked", JSON.stringify(reasons), JSON.stringify(article), stamp, stamp).run();
      if (check.ok) {
        await env.DB.prepare("INSERT INTO editions (slug, revision, published, content) VALUES (?, 1, 0, ?)").bind(slug, JSON.stringify(article)).run();
        await mark("drafted");
        report.drafted++;
      } else {
        await mark("blocked", check.reasons.join(" "));
        report.blocked++;
      }
    } catch (error) {
      await mark("failed", String(error.message).slice(0, 500));
      report.failed++;
    }
  }
  return report;
}

async function setItem(env, slug, status) {
  await env.DB.prepare("UPDATE pipeline_items SET status = ?, updated_at = ? WHERE slug = ?").bind(status, new Date().toISOString(), slug).run();
}

// 3. Auto mode only (POSTING_MODE=auto AND AUTO_POSTING_ENABLED=true): publish one passing draft per run
// within the daily target, then post editions once they are live, inside the cadence gate.
export async function autoAdvance(env, now) {
  const report = { published: null, posted: null };
  const { cadence } = loadConfig(env);
  const settings = settingsStore(env);
  const live = await env.DB.prepare("SELECT slug FROM pipeline_items WHERE status = 'published' ORDER BY updated_at LIMIT 1").first();
  if (live && !(await gate(env, now, "auto"))) {
    const edition = await latestPublished(env, live.slug);
    if (edition && await editionIsLive(edition.url, edition.revision)) {
      const approval = await ledger.record(env, { kind: "x_post", slug: live.slug, revision: edition.revision, text: edition.text,
        imageKey: edition.article.image?.key, ...PIPELINE_ACTOR, decision: "auto", mode: "auto",
        draftedText: edition.text });
      const sent = await sendPost(env, { slug: live.slug, revision: edition.revision, text: edition.text, image: edition.article.image });
      await ledger.setOutcome(env, approval.id, sent.status, sent.postId || null);
      await setItem(env, live.slug, sent.ok ? "posted" : "failed");
      report.posted = { slug: live.slug, status: sent.status };
    }
  }
  const publishedToday = (await env.DB.prepare("SELECT COUNT(*) AS n FROM pipeline_items WHERE status IN ('published','posted') AND updated_at >= ?")
    .bind(new Date(now - 86400_000).toISOString()).first()).n;
  // Fresh drafts only: younger than draftMaxAgeHours and drafted after AUTO_DRAFTS_AFTER (clears an old backlog).
  const cutoff = Math.max(now - cadence.draftMaxAgeHours * 3600_000, Date.parse(env.AUTO_DRAFTS_AFTER || "") || 0);
  // Fresh drafts in Posting Guidance reach order (priority.mjs), newest first within a tier. Drafts made
  // before priorities were stored are scored from their X copy and lead. Drafts that are filler or have a
  // placeholder title (drafted before the content checks existed) are marked blocked so they are not picked again.
  let next = null;
  if (publishedToday < cadence.postsPerDay) {
    const { results: candidates } = await env.DB.prepare(
      "SELECT p.slug, p.payload, p.created_at, l.url AS lead_url, l.title AS lead_title, l.kind AS lead_kind FROM pipeline_items p LEFT JOIN leads l ON l.id = p.lead_id WHERE p.status = 'drafted' AND p.created_at >= ? ORDER BY p.created_at DESC LIMIT 50",
    ).bind(new Date(cutoff).toISOString()).all();
    const publishedCounts = await publishedByGroup(env, now);
    const ranked = candidates.map((candidate) => {
      const article = JSON.parse(candidate.payload);
      const priority = article.priority?.tier ? article.priority
        : draftPriority({ xCopy: article.xCopy }, { kind: candidate.lead_kind }, article.claims);
      return { candidate, article, priority, at: Date.parse(candidate.created_at) || 0 };
    }).sort(byPriority);
    for (const { candidate, article } of ranked) {
      // Claim-to-Record Tier-1 corrections stay in the editor queue for human review; never auto-publish.
      if (article.pipeline?.queueOnly === true || article.pipeline?.track === "claim-to-record") continue;
      const filler = fillerReason({ url: candidate.lead_url || article.sources?.[0]?.url || "",
        title: [candidate.lead_title, article.title].filter(Boolean).join(" "), summary: article.summary });
      // Drafts made before the substance floor existed are checked again before auto-publishing.
      const thin = substanceReason({ url: candidate.lead_url || article.sources?.[0]?.url || "", title: article.title,
        summary: article.summary, xCopy: article.xCopy, paragraphs: article.paragraphs, leadTitle: candidate.lead_title });
      // A draft that repeats a story already published or posted in the last 48 hours is not published.
      const dup = await duplicateOf(env, { title: article.title, leadTitle: candidate.lead_title, url: candidate.lead_url || article.sources?.[0]?.url },
        now, { statuses: ["published", "published_manual", "posted"], exceptSlug: candidate.slug });
      // Editorial gate again on drafts made before it existed: beat, bill provisions (from the stored
      // claim quotes, which come from the fetched source), and legislative-plumbing captions.
      const draftUrl = candidate.lead_url || article.sources?.[0]?.url || "";
      const draftSource = article.pipeline?.sourceId || "";
      const quoted = (article.claims || []).map((claim) => claim.quote || "").join("\n");
      const editorial = editorialReason({ sourceId: draftSource, url: draftUrl, title: [candidate.lead_title, article.title].filter(Boolean).join(" "),
        summary: article.summary, text: [quoted, article.xCopy || "", ...(article.paragraphs || [])].join("\n") });
      // Provisions were checked on the fetched source at draft time and recorded on the article. Older
      // drafts have no record; their stored claim quotes stand in for the source text.
      const stubDraft = isLegislative({ sourceId: draftSource, url: draftUrl }) && article.pipeline?.billProvisions === true ? null
        : billSubstanceReason({ sourceId: draftSource, url: draftUrl, sourceText: quoted });
      const plumbing = legislativePlumbingReason(article.xCopy);
      const docExist = documentExistenceReason(article.xCopy);
      const unresolvedWire = (candidate.lead_kind === "wire_tip" || article.pipeline?.leadKind === "wire_tip")
        && !(article.claims || []).some((c) => c.primary && c.sourceUrl);
      const autoStakes = candidate.lead_kind === "x" || article.pipeline?.stakes?.score != null ? null
        : stakesReason({ sourceId: draftSource, url: draftUrl, title: [candidate.lead_title, article.title].filter(Boolean).join(" "),
          summary: article.summary, text: [quoted, article.xCopy || "", ...(article.paragraphs || [])].join("\n") }, cadence);
      // Source cap: leave the draft as it is and try another source; it can publish once the window frees.
      const capped = sourceCapReason({ sourceId: draftSource, url: draftUrl }, publishedCounts, cadence);
      if (!editorial && !stubDraft && !plumbing && !docExist && !unresolvedWire && !autoStakes && capped && !filler && !thin && !dup && !isPlaceholderTitle(article.title)) {
        report.sourceCapped = [...(report.sourceCapped || []), candidate.slug];
        continue;
      }
      const gate = editorial ? editorial.code + ": " + editorial.reason : stubDraft ? stubDraft.code + ": " + stubDraft.reason
        : unresolvedWire ? "unresolved_wire_tip: wire tip has no verified primary document"
        : autoStakes ? autoStakes.code + ": " + autoStakes.reason
        : plumbing ? "legislative_plumbing_slop: " + plumbing
        : docExist ? "document_existence_slop: " + docExist : null;
      const reason = isPlaceholderTitle(article.title) ? "placeholder title" : filler || thin
        || (dup ? "duplicate: " + dup.reason + " as " + dup.slug : null) || (gate ? "editorial: " + gate : null);
      if (!reason) { next = candidate; break; }
      await env.DB.prepare("UPDATE pipeline_items SET status = 'blocked', reasons = ?, updated_at = ? WHERE slug = ? AND status = 'drafted'")
        .bind(JSON.stringify([(reason.startsWith("duplicate:") ? "Duplicate: " + reason.slice(10) : reason.startsWith("editorial: ") ? "Editorial gate: " + reason.slice(11) : "Filler: " + reason) + "."]), new Date(now).toISOString(), candidate.slug).run();
      report.fillerSkipped = [...(report.fillerSkipped || []), candidate.slug];
    }
  }
  if (next) {
    const draft = await env.DB.prepare("SELECT revision, content FROM editions WHERE slug = ? ORDER BY revision DESC LIMIT 1").bind(next.slug).first();
    const article = JSON.parse(draft.content);
    if (await publishProblem(article, env)) return report;
    const result = await env.DB.prepare(
      "INSERT INTO editions (slug, revision, published, content) SELECT ?, ?, 1, ? WHERE ? = (SELECT MAX(revision) FROM editions WHERE slug = ?)",
    ).bind(next.slug, draft.revision + 1, draft.content, draft.revision, next.slug).run();
    if (result.meta.changes) {
      await ledger.record(env, { kind: "site_publish", slug: next.slug, revision: draft.revision + 1, text: JSON.parse(draft.content).title,
        ...PIPELINE_ACTOR, decision: "auto", mode: "auto" });
      await setItem(env, next.slug, "published");
      await settings.set("pending_deploy", "1");
      report.published = next.slug;
    }
  }
  return report;
}

// 4. One Pages deploy per deployMinGapMinutes, however many editions were published.
export async function flushDeploy(env, now) {
  const settings = settingsStore(env);
  if (await settings.get("pending_deploy") !== "1") return null;
  const last = Number(await settings.get("last_deploy_at") || 0);
  if (now - last < loadConfig(env).cadence.deployMinGapMinutes * 60_000) return null;
  const result = await deployment(env);
  if (result.queued) {
    await settings.set("pending_deploy", "0");
    await settings.set("last_deploy_at", now);
  }
  return result;
}

export async function runPipeline(env, now = Date.now()) {
  const mode = postingMode(env);
  const report = { mode, killSwitch: await killSwitchOn(env) };
  report.monitor = await monitor(env, now);
  report.draft = await draftLeads(env, now);
  if (!report.killSwitch) {
    report.scheduled = await dispatchScheduled(env, (e) => gate(e, now, "queue"));
    if (mode === "auto") report.auto = await autoAdvance(env, now);
  }
  report.deploy = await flushDeploy(env, now);
  await settingsStore(env).set("last_run", JSON.stringify({ at: new Date(now).toISOString(), ...report }));
  return report;
}
