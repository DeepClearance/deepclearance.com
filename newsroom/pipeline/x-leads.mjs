import { isPrimaryUrl } from "./config.mjs";
import { resolvePrimarySource } from "./lead-resolver.mjs";

const DEFAULT_MAX_RESOLVE = 3;

// Reads recent posts from fast lead accounts (read-only, app bearer token X_BEARER_TOKEN).
// A post is only a pointer: when it links to an allowed primary-source domain, that URL becomes the
// lead directly. When a breaking post has no primary-source link, the lead resolver searches primary
// registries (bounded per run) to find and verify the underlying primary source — fail-closed, never
// citing the X post as a primary source.
export async function readLeadAccounts(env, accounts, primaryDomains, settings, options = {}) {
  if (!env.X_BEARER_TOKEN || !accounts.length) return [];
  const maxResolve = Math.max(0, Number(options.maxResolve ?? DEFAULT_MAX_RESOLVE));
  let resolveAttempts = 0;
  const leads = [];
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
      let url = (post.entities?.urls || []).map((entry) => entry.unwound_url || entry.expanded_url)
        .find((link) => isPrimaryUrl(link, primaryDomains));
      if (!url && title && resolveAttempts < maxResolve) {
        resolveAttempts++;
        const resolved = await resolvePrimarySource({ title, summary: "" }, primaryDomains, env).catch(() => null);
        if (resolved?.url && isPrimaryUrl(resolved.url, primaryDomains)) url = resolved.url;
      }
      if (!url) continue;
      leads.push({ sourceId: `x:${account.username}`, kind: "x", url, title,
        summary: "", publishedAt: post.created_at || null, via: `https://x.com/${account.username}/status/${post.id}` });
    }
  }
  return leads;
}
