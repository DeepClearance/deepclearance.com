// Read-only feed of @deepclearance X posts for The Bridge's /b/deepclearance page.
// GET /api/peer/x-feed with header x-dedupe-key: DEDUPE_PEER_KEY (same peer auth as the duplicate check).
// Posted posts only: approved or auto posts the newsroom sent. Queued posts are left out.
// Only the public tweet text, ids and times leave the Worker: no approver, note, hash or token.
// image_url is always null: card images sit behind the editor sign-in, so there is no public address to give.

export const FEED_PATH = "/api/peer/x-feed";
export const FEED_LIMIT = 50;
const POST_URL = "https://x.com/i/web/status/";

// x_distribution.updated_at is SQLite CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC).
const isoUtc = (value) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value;

export async function peerFeed(env, now = new Date()) {
  const { results } = await env.DB.prepare(
    "SELECT a.ref, a.text, a.post_id, COALESCE(d.updated_at, a.decided_at) AS at FROM approvals a LEFT JOIN x_distribution d ON d.slug = a.slug AND d.post_id = a.post_id WHERE a.kind = 'x_post' AND a.decision IN ('approved','auto') AND a.outcome = 'posted' AND a.post_id IS NOT NULL ORDER BY datetime(COALESCE(d.updated_at, a.decided_at)) DESC, a.id DESC LIMIT ?",
  ).bind(FEED_LIMIT).all();
  return {
    generated_at: now.toISOString(),
    posts: results.map((row) => ({
      id: row.ref, status: "posted", posted_at: isoUtc(row.at), text: row.text,
      url: `${POST_URL}${row.post_id}`, x_post_id: row.post_id, image_url: null,
    })),
  };
}
