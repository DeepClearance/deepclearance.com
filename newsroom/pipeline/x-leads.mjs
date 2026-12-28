import { isPrimaryUrl } from "./config.mjs";
import { resolvePrimarySource, matchWireTipToPrimaryRecord } from "./lead-resolver.mjs";
import { createActiveLookupBudget } from "./active-lookup.mjs";
import { editorialReason } from "./editorial.mjs";
import { findOriginalReport, isOriginalReportUrl } from "./original-report.mjs";

const DEFAULT_MAX_RESOLVE = 3;
const PENDING_KEY = "x_pending_leads";
export const PENDING_TTL_HOURS = 24;
export const PENDING_MAX_ATTEMPTS = 6;
const PENDING_MAX_STORED = 30;
export const ORIGINAL_REPORT_MARK = "[original_report:";

export const originalReportMark = (outlet) => `${ORIGINAL_REPORT_MARK}${outlet}]`;
// Text of the outlet's own RSS item, stored when the article page was bot-walled.
export function rssEvidenceText(summary) {
  const m = String(summary || "").match(/^\[original_report:[^\]]{1,60}\]\[rss_evidence\]([\s\S]+)$/);
  return m ? m[1].trim() : null;
}

export function originalReportOutlet(summary) {
  const m = String(summary || "").match(/^\[original_report:([^\]]{1,60})\]/);
  return m ? m[1] : null;
}

async function loadPending(settings) {
  try { const v = JSON.parse((await settings.get(PENDING_KEY)) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}

// Reads recent posts from fast lead accounts (read-only, app bearer token X_BEARER_TOKEN).
// A post is only a pointer: when it links to an allowed primary-source domain, that URL becomes the
// lead directly. When a breaking post has no primary-source link, the lead resolver searches primary
// registries (bounded per run) to find and verify the underlying primary source — fail-closed, never
// citing the X post as a primary source.
//
// Added 2026-12-28 (Josh: "You should be able to find the source and add it"): a linkless post that
// the registry step cannot resolve gets the same active primary-source lookup as RSS wire tips, then
// an original-report fallback that attaches the news report the post cites. Unresolved linkless posts
// are kept in settings and retried on later runs, because since_id moves past them.
export async function readLeadAccounts(env, accounts, primaryDomains, settings, options = {}) {
  if (!env.X_BEARER_TOKEN || !accounts.length) return [];
  const maxResolve = Math.max(0, Number(options.maxResolve ?? DEFAULT_MAX_RESOLVE));
  const now = options.now || (() => new Date());
  const fetchImpl = options.fetchImpl;
  let resolveAttempts = 0;
  const activeBudget = createActiveLookupBudget(options.activeLookupTips ?? undefined);
  const leads = [];
  const pending = await loadPending(settings);
  const seenIds = new Set();

  const resolveLinkless = async (post, account) => {
    const title = post.title;
    // Existing registry step first (unchanged).
    const resolved = await resolvePrimarySource({ title, summary: "" }, primaryDomains, env).catch(() => null);
    if (resolved?.url && isPrimaryUrl(resolved.url, primaryDomains)) return { url: resolved.url, summary: "" };
    // Off-beat posts never trigger the lookups.
    if (editorialReason({ sourceId: "wire-tip", url: post.via, title, summary: "", requireBeat: false })) return null;
    // Same active primary-source lookup as RSS wire tips. The stakes gate inside it is not applied to
    // X leads: it scores 0 on stories like the Eisenkot/Channel 12 post, which is the case this fixes.
    const match = await matchWireTipToPrimaryRecord(
      { title, summary: "", url: post.via, outlet: account.username, publishedAt: post.createdAt },
      primaryDomains, env, now, { minStakesScore: 0, activeLookupBudget: activeBudget, fetchImpl },
    ).catch(() => null);
    if (match?.ok && match.url && isPrimaryUrl(match.url, primaryDomains)) return { url: match.url, summary: "" };
    const report = await findOriginalReport({ title, publishedAt: post.createdAt }, { fetchImpl, now }).catch(() => null);
    if (report?.ok && report.url && isOriginalReportUrl(report.url)) {
      const rss = report.evidence_kind === "rss_item" ? `[rss_evidence]${String(report.excerpt || "").replace(/\s+/g, " ").slice(0, 800)}` : "";
      return { url: report.url, summary: originalReportMark(report.outlet) + rss, originalReport: report };
    }
    return null;
  };

  const fresh = [];
  for (const account of accounts) {
    const key = `x_since:${account.id}`;
    const since = await settings.get(key);
    const params = new URLSearchParams({ max_results: "20", exclude: "retweets,replies", "tweet.fields": "created_at,entities" });
    if (since) params.set("since_id", since);
    const response = await fetch(`https://api.x.com/2/users/${account.id}/tweets?${params}`, {
      headers: { authorization: `Bearer ${env.X_BEARER_TOKEN}` }, signal: AbortSignal.timeout(15000), redirect: "manual",
    });
    if (response.status === 429) break;
    if (!response.ok) continue;
    const body = await response.json();
    if (body.meta?.newest_id) await settings.set(key, body.meta.newest_id);
    for (const post of body.data || []) {
      const title = post.text.replace(/https:\/\/t\.co\/\S+/g, "").trim();
      const url = (post.entities?.urls || []).map((entry) => entry.unwound_url || entry.expanded_url)
        .find((link) => isPrimaryUrl(link, primaryDomains));
      const item = { id: String(post.id), title, createdAt: post.created_at || null, via: `https://x.com/${account.username}/status/${post.id}`,
        account: { id: account.id, username: account.username } };
      if (url) {
        leads.push({ sourceId: `x:${account.username}`, kind: "x", url, title, summary: "", publishedAt: item.createdAt, via: item.via });
        continue;
      }
      if (title) fresh.push(item);
    }
  }

  // Retry queue: previously unresolved linkless posts, oldest first, within TTL and attempt cap.
  const nowMs = now().getTime();
  const freshIds = new Set(fresh.map((p) => p.id));
  const retry = pending.filter((p) => !freshIds.has(p.id));
  const queue = [...fresh, ...retry];
  const keep = [];
  for (const post of queue) {
    if (seenIds.has(post.id)) continue;
    seenIds.add(post.id);
    // TTL counts from when the pipeline first saw the post, not from the post time.
    const ageH = post.firstSeen ? (nowMs - Date.parse(post.firstSeen)) / 3600_000 : 0;
    if (ageH > PENDING_TTL_HOURS || (post.attempts || 0) >= PENDING_MAX_ATTEMPTS) continue;
    if (!post.title || resolveAttempts >= maxResolve) { keep.push(post); continue; }
    resolveAttempts++;
    const found = await resolveLinkless(post, post.account);
    if (found) {
      leads.push({ sourceId: `x:${post.account.username}`, kind: "x", url: found.url, title: post.title,
        summary: found.summary, publishedAt: post.createdAt, via: post.via });
      continue;
    }
    keep.push({ ...post, attempts: (post.attempts || 0) + 1, firstSeen: post.firstSeen || now().toISOString() });
  }
  await settings.set(PENDING_KEY, JSON.stringify(keep.slice(-PENDING_MAX_STORED)));
  return leads;
}
