import { canApprove } from "./auth.mjs";
import { publishEdition, publishProblem } from "./editions.mjs";
import * as ledger from "./ledger.mjs";
import { seal, unseal } from "./seal.mjs";
import { checkPost, composePost } from "./x-text.mjs";
import { askBridge, bridgePeerOff, fingerprint, localMatches, sameRecord } from "./x-dedupe.mjs";
import { postedDuplicateOf } from "../pipeline/dedup.mjs";

const site = "https://deepclearance.com";
const api = "https://api.x.com/2";
const TOKEN_LABEL = "x_token:1";

export async function fetchX(path, options) {
  return fetch(api + path, { ...options, signal: AbortSignal.timeout(15000), redirect: "manual" });
}

export const clientAuth = (env) => "Basic " + btoa(env.X_CLIENT_ID + ":" + env.X_CLIENT_SECRET);

export async function storeRefreshToken(env, refreshToken) {
  const sealed = await seal(env.X_TOKEN_KEY, refreshToken, TOKEN_LABEL);
  await env.DB.prepare(
    "INSERT INTO x_token (id, iv, ciphertext) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  ).bind(sealed.iv, sealed.ciphertext).run();
}

// The X connection as the editor may see it: never a token. Connected means the app credentials are
// set, a refresh token exists (sealed in D1 from Connect X, or the legacy X_REFRESH_TOKEN seed), and
// the account to post as is known (X_ACCOUNT_ID pins it; otherwise the account recorded by Connect X).
export async function xConnection(env) {
  const clientReady = Boolean(env.X_CLIENT_ID && env.X_CLIENT_SECRET && env.X_TOKEN_KEY);
  const sealed = await env.DB.prepare("SELECT 1 FROM x_token WHERE id = 1").first();
  const row = await env.DB.prepare("SELECT account_id, username, connected_by, connected_at FROM x_connection WHERE id = 1").first();
  const source = sealed ? "newsroom" : env.X_REFRESH_TOKEN ? "legacy-seed" : null;
  const accountId = env.X_ACCOUNT_ID || row?.account_id || null;
  return {
    clientReady, connected: Boolean(clientReady && source && accountId), source, accountId,
    accountPinned: Boolean(env.X_ACCOUNT_ID), username: row && row.account_id === accountId ? row.username : null,
    connectedBy: row?.connected_by || null, connectedAt: row?.connected_at || null,
  };
}

export async function xConfigured(env) {
  return (await xConnection(env)).connected;
}

// X refresh tokens are single-use: every refresh returns a new one, which must be stored before the
// next call. The current token is kept sealed in D1 (strongly consistent, unlike KV) under X_TOKEN_KEY.
// Connect X in the editor writes the first one; X_REFRESH_TOKEN is only a legacy seed for deployments
// that were authorized before Connect X existed, used until the first rotation.
async function credentials(env) {
  const stored = await env.DB.prepare("SELECT iv, ciphertext FROM x_token WHERE id = 1").first();
  const refreshToken = stored ? await unseal(env.X_TOKEN_KEY, stored, TOKEN_LABEL) : env.X_REFRESH_TOKEN;
  if (!refreshToken) throw new Error("X is not connected. Use Connect X in the newsroom.");
  const response = await fetchX("/oauth2/token", {
    method: "POST",
    headers: {
      authorization: clientAuth(env),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  if (!response.ok) throw new Error("X authorization failed. Check the newsroom X connection.");
  const tokens = await response.json();
  if (tokens.refresh_token) await storeRefreshToken(env, tokens.refresh_token);
  if (!tokens.access_token) throw new Error("X did not return a user access token.");
  return tokens.access_token;
}

function result(row) {
  return { status: row?.status || "ready", postUrl: row?.post_id ? `https://x.com/i/web/status/${row.post_id}` : null };
}

export function xPayload(slug, article) {
  const url = `${site}/dispatches/${slug}/`;
  return { url, text: composePost(article.xCopy, url) };
}

export async function latestPublished(env, slug) {
  const published = await env.DB.prepare(
    "SELECT revision, content FROM editions WHERE slug = ? AND published = 1 ORDER BY revision DESC LIMIT 1",
  ).bind(slug).first();
  if (!published) return null;
  const article = JSON.parse(published.content);
  return { revision: published.revision, article, ...xPayload(slug, article) };
}

export async function editionIsLive(url, revision) {
  const page = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: "manual", cache: "no-store" }).catch(() => null);
  return Boolean(page?.ok) && (await page.text()).includes(`name="dispatch-revision" content="${revision}"`);
}

// Best effort: is this post already among @deepclearance's last 100 posts on X (for example one made by hand)?
// Same rule as the ledger check, on the text with t.co links expanded. A read that fails does not block the send.
async function postedOnX(accountId, headers, { text, url }) {
  const response = await fetchX(`/users/${accountId}/tweets?max_results=100&exclude=retweets&tweet.fields=created_at,entities`, { headers }).catch(() => null);
  if (!response?.ok) return false;
  const asked = fingerprint(text, url);
  for (const post of (await response.json().catch(() => null))?.data ?? []) {
    let full = String(post.text ?? "");
    for (const link of post.entities?.urls ?? []) full = full.replace(link.url, link.expanded_url ?? link.url);
    if (sameRecord(asked, { ...fingerprint(full, null), at: post.created_at })) return true;
  }
  return false;
}

// Claims the single send slot, uploads the optional card, posts, and records the outcome.
// Returns { ok, status, postId?, error? }; status "held" when the cross-system duplicate check did not clear it.
// Callers must have written a ledger row first.
export async function sendPost(env, { slug, revision, text, image }) {
  const claim = await env.DB.prepare(
    "INSERT OR IGNORE INTO x_distribution (slug, revision, status) SELECT ?, ?, 'sending' WHERE ? = (SELECT MAX(revision) FROM editions WHERE slug = ? AND published = 1) ON CONFLICT(slug) DO UPDATE SET revision = excluded.revision, status = 'sending', updated_at = CURRENT_TIMESTAMP WHERE x_distribution.status = 'failed'",
  ).bind(slug, revision, revision, slug).run();
  if (!claim.meta.changes) return { ok: false, status: "busy", error: "An X send is already active, or the edition changed." };

  const finish = (state, id = null) => env.DB.prepare(
    "UPDATE x_distribution SET status = ?, post_id = ?, updated_at = CURRENT_TIMESTAMP WHERE slug = ? AND revision = ? AND status = 'sending'",
  ).bind(state, id, slug, revision).run();

  // Duplicate check, on when DEDUPE_ENABLED = "true". Held = not sent; a person checks X, then re-approves.
  // Default: The Bridge must say it has no approved, sending or sent copy of this post; no answer or an
  // unreadable one holds it too. BRIDGE_PEER_DEDUPE = "off": The Bridge is not asked (and its config is not
  // needed); the newsroom's own ledger decides here, and @deepclearance's recent posts on X below.
  const peerOff = env.DEDUPE_ENABLED === "true" && bridgePeerOff(env);
  const held = async (reason) => {
    await finish("failed");
    return { ok: false, status: "held", error: `${reason} Not sent. Check @deepclearance on X before approving it again.` };
  };
  if (env.DEDUPE_ENABLED === "true") {
    const url = `${site}/dispatches/${slug}/`;
    if (peerOff) {
      const own = await localMatches(env, { text, url }, Date.now(), slug);
      if (own.length) return held(`The newsroom already has this post (${[...new Set(own.map((m) => m.state))].join(", ")}).`);
    } else {
      const peer = await askBridge(env, { text, url });
      if (peer.verdict !== "clear") return held(peer.reason);
    }
  }

  // Story-level duplicate guard, always on: a different dispatch of the same or a near-duplicate story
  // already went out (or is going out) on X. Held, not sent; a person checks X.
  const storyDup = await postedDuplicateOf(env, slug).catch(() => null);
  if (storyDup) {
    await finish("failed");
    return { ok: false, status: "held", error: "Another dispatch (" + storyDup.slug + ", " + storyDup.status + ") is the same or a near-duplicate story: " + storyDup.reason + ". Not sent. Check @deepclearance on X before approving it again." };
  }

  let submitted = false;
  try {
    const { accountId } = await xConnection(env);
    if (!accountId) throw new Error("X is not connected. Use Connect X in the newsroom.");
    const accessToken = await credentials(env);
    const headers = { authorization: `Bearer ${accessToken}` };
    const who = await fetchX("/users/me", { headers });
    if (!who.ok || (await who.json()).data?.id !== accountId) throw new Error("The authorized X account does not match Deep Clearance.");
    if (peerOff && (await postedOnX(accountId, headers, { text, url: `${site}/dispatches/${slug}/` }))) {
      return held("@deepclearance already has this post on X.");
    }
    const jsonHeaders = { ...headers, "content-type": "application/json" };
    let mediaIds = [];
    if (image?.key) {
      const card = await env.MEDIA.get(image.key);
      if (!card) throw new Error("The approved card is missing.");
      const media = new FormData();
      media.set("media_category", "tweet_image");
      media.set("media", new Blob([await card.arrayBuffer()], { type: card.httpMetadata.contentType }), image.key);
      const upload = await fetchX("/media/upload", { method: "POST", headers, body: media });
      const mediaId = upload.ok ? (await upload.json()).data?.id : null;
      if (!mediaId) throw new Error("X did not accept the card upload.");
      const alt = await fetchX("/media/metadata", { method: "POST", headers: jsonHeaders,
        body: JSON.stringify({ id: mediaId, metadata: { alt_text: { text: image.alt } } }),
      });
      if (!alt.ok) throw new Error("X did not accept the card alt text.");
      mediaIds = [mediaId];
    }
    submitted = true;
    const response = await fetchX("/tweets", {
      method: "POST", headers: jsonHeaders,
      body: JSON.stringify(mediaIds.length ? { text, media: { media_ids: mediaIds } } : { text }),
    });
    if ([400, 401, 403, 404, 422, 429].includes(response.status)) {
      submitted = false;
      throw new Error(`X rejected the post (HTTP ${response.status}).`);
    }
    const id = response.ok ? (await response.json()).data?.id : null;
    if (typeof id !== "string" || !/^\d+$/.test(id)) throw new Error("X returned no confirmed post ID.");
    await finish("posted", id);
    return { ok: true, status: "posted", postId: id };
  } catch (error) {
    await finish(submitted ? "uncertain" : "failed");
    return { ok: false, status: submitted ? "uncertain" : "failed",
      error: submitted ? "X may have received the post. Check the account before any manual recovery." : error.message };
  }
}

// The newest saved revision, published or not: what Review X post shows and what an approval covers.
async function latestSaved(env, slug) {
  const row = await env.DB.prepare(
    "SELECT revision, published, content FROM editions WHERE slug = ? ORDER BY revision DESC LIMIT 1",
  ).bind(slug).first();
  if (!row) return null;
  const article = JSON.parse(row.content);
  return { revision: row.revision, published: Boolean(row.published), article, ...xPayload(slug, article) };
}

const WAITING_FOR_SITE = "Waiting for the website edition to go live.";

// Review X post and the approver's decision. In queue mode a named approver's approval is the only
// publishing step: if the reviewed revision is a saved draft, approving publishes it to the website
// (same content checks as Publish to website, ledger row as the approver, site rebuild requested), then
// records the X approval before anything is sent. The post goes out now if the page is live and the
// cadence gate is open; otherwise it is scheduled and the cron sends it once both hold.
export async function xRoute(request, env, slug, json, identity, gate = async () => null) {
  // gate(env) returns null, { kind: "kill" } (refuse) or { kind: "rate" } (record the approval, send later).
  const getStatus = () => env.DB.prepare("SELECT status, post_id FROM x_distribution WHERE slug = ?").bind(slug).first();
  const edition = await latestSaved(env, slug);
  if (!edition) return json({ error: "Save the Dispatch before reviewing its X post." }, 404);
  const { article, text } = edition;
  const status = await getStatus();
  const check = checkPost(text);
  if (request.method === "GET") {
    return json({ ...result(status), configured: await xConfigured(env), text, length: check.length, maxLength: check.max,
      image: article.image, revision: edition.revision, published: edition.published,
      siteProblem: edition.published ? null : await publishProblem(article, env, { media: false }),
      canApprove: canApprove(identity, env) });
  }

  const body = await request.json();
  if (!canApprove(identity, env)) return json({ error: "Only a named approver listed in X_APPROVERS can decide on X posts." }, 403);
  if (body.revision !== edition.revision) return json({ error: "The Dispatch changed since you reviewed it. Review it again." }, 409);
  if (body.text !== text) return json({ error: "The X text changed since you reviewed it. Review it again." }, 409);
  const entry = { kind: "x_post", slug, text, imageKey: article.image?.key, actor: identity.user,
    actorMethod: identity.method, mode: "queue", note: typeof body.note === "string" ? body.note.slice(0, 1000) : null,
    draftedText: article.draftXCopy ? composePost(article.draftXCopy, edition.url) : null };

  if (body.decision === "reject") {
    const { ref } = await ledger.record(env, { ...entry, revision: edition.revision, decision: "rejected" });
    return json({ ...result(status), decision: "rejected", ref });
  }
  if (body.decision !== "approve") return json({ error: "Decision must be approve or reject." }, 400);
  if (!(await xConfigured(env))) return json({ error: "X is not connected. Use Connect X in the newsroom." }, 409);
  if (!check.ok) return json({ error: `The X post is ${check.length} of ${check.max} weighted characters (links count as 23). Shorten the X copy and save again.` }, 400);
  if (article.image && !article.image.alt) return json({ error: "The card needs alt text." }, 400);
  if (status && status.status !== "failed") {
    return json({ error: "This Dispatch already has a send record. Check its X status.", ...result(status) }, 409);
  }
  const blocked = await gate(env);
  if (blocked?.kind === "kill") return json({ error: blocked.reason }, 409);

  let revision = edition.revision;
  let website = null;
  if (!edition.published) {
    const problem = await publishProblem(article, env);
    if (problem) return json({ error: problem }, 400);
    website = await publishEdition(env, { slug, revision, article, identity });
    if (!website) return json({ error: "This story changed. Review it again." }, 409);
    revision = website.revision;
  }

  const approval = await ledger.record(env, { ...entry, revision, decision: "approved" });
  const waiting = blocked?.reason
    || (website || !(await editionIsLive(edition.url, revision)) ? WAITING_FOR_SITE : null);
  if (waiting) {
    await ledger.setOutcome(env, approval.id, "scheduled");
    await env.DB.prepare(
      "INSERT INTO scheduled_posts (slug, revision, text, approval_id, approved_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(slug) DO UPDATE SET revision = excluded.revision, text = excluded.text, approval_id = excluded.approval_id, approved_at = excluded.approved_at",
    ).bind(slug, revision, text, approval.id, new Date().toISOString()).run();
    return json({ status: "scheduled", reason: waiting, ref: approval.ref, website });
  }
  const sent = await sendPost(env, { slug, revision, text, image: article.image });
  await ledger.setOutcome(env, approval.id, sent.status, sent.postId || null);
  if (!sent.ok) return json({ error: sent.error, status: sent.status, ref: approval.ref }, ["busy", "held"].includes(sent.status) ? 409 : 502);
  return json({ ...result({ status: "posted", post_id: sent.postId }), ref: approval.ref, website });
}

// Sends at most one approved-and-scheduled post when the gate allows, oldest approval first. A post
// waits while its approved revision is not yet published or not yet live (site deploy pending). It
// lapses only when a newer published edition replaced the one that was approved.
export async function dispatchScheduled(env, gate, batch = 5) {
  const { results } = await env.DB.prepare("SELECT * FROM scheduled_posts ORDER BY approved_at LIMIT ?").bind(batch).all();
  if (!results.length || await gate(env)) return null;
  let report = null;
  for (const next of results) {
    const edition = await latestPublished(env, next.slug);
    if (edition && (edition.revision > next.revision || (edition.revision === next.revision && edition.text !== next.text))) {
      await ledger.setOutcome(env, next.approval_id, "lapsed: a newer edition replaced it");
      await env.DB.prepare("DELETE FROM scheduled_posts WHERE slug = ?").bind(next.slug).run();
      report ??= { slug: next.slug, status: "lapsed" };
      continue;
    }
    if (!edition || edition.revision < next.revision || !(await editionIsLive(edition.url, next.revision))) {
      report ??= { slug: next.slug, status: "waiting-for-site" };
      continue;
    }
    const sent = await sendPost(env, { slug: next.slug, revision: next.revision, text: next.text, image: edition.article.image });
    if (sent.status === "busy") return { slug: next.slug, status: "busy" };
    await ledger.setOutcome(env, next.approval_id, sent.status, sent.postId || null);
    await env.DB.prepare("DELETE FROM scheduled_posts WHERE slug = ?").bind(next.slug).run();
    return { slug: next.slug, status: sent.status };
  }
  return report;
}
