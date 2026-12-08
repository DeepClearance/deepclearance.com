import { settingsStore } from "../pipeline/settings.mjs";
import { deployment } from "./deploy.mjs";
import * as ledger from "./ledger.mjs";

export function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function webUrl(value) {
  try { return ["https:", "http:"].includes(new URL(value).protocol); }
  catch { return false; }
}

// The website's content bar: why this article cannot be published, or null. `media: false` skips the
// R2 lookup of the card, for read-only checks.
export async function publishProblem(article, env, { media = true } = {}) {
  const sources = article.sources || [];
  if (!article.title || !article.summary || !article.paragraphs?.length || !isDate(article.date)
    || !sources.length || sources.some(source => !source.title || !webUrl(source.url))
    || (article.updates || []).some(update => !isDate(update.date) || !update.text)) {
    return "Publishing requires a headline, summary, date, article, valid sources and complete corrections.";
  }
  if (article.image && (!article.image.alt || (media && !(await env.MEDIA.head(article.image.key))))) {
    return "The card needs a valid upload and alt text.";
  }
  return null;
}

// Publishes `article` as revision + 1, only if `revision` is still the newest saved revision. Records the
// site publish in the ledger as `identity` and asks GitHub to rebuild the site; a refused request is
// left pending for the cron to retry. Returns null when the story changed underneath.
export async function publishEdition(env, { slug, revision, article, identity }) {
  const result = await env.DB.prepare(
    "INSERT INTO editions (slug, revision, published, content) SELECT ?, ?, 1, ? WHERE ? = COALESCE((SELECT MAX(revision) FROM editions WHERE slug = ?), 0)",
  ).bind(slug, revision + 1, JSON.stringify(article), revision, slug).run();
  if (!result.meta.changes) return null;
  await env.DB.prepare("UPDATE pipeline_items SET status = 'published_manual', updated_at = ? WHERE slug = ? AND status = 'drafted'")
    .bind(new Date().toISOString(), slug).run();
  const { ref } = await ledger.record(env, { kind: "site_publish", slug, revision: revision + 1, text: article.title,
    imageKey: article.image?.key, actor: identity.user, actorMethod: identity.method, decision: "approved", mode: "queue" });
  const deploy = await deployment(env);
  if (!deploy.queued) await settingsStore(env).set("pending_deploy", "1");
  return { revision: revision + 1, ref, deployment: deploy };
}
