import { settingsStore } from "../pipeline/settings.mjs";
import { fetchEvidence } from "../pipeline/evidence.mjs";
import { deployment } from "./deploy.mjs";
import { indexHoldsRelated } from "./intel-search.mjs";
import * as ledger from "./ledger.mjs";
import { materialityProblem } from "./materiality.mjs";
import { slugMatchesHeadline } from "./slugify.mjs";

export function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function webUrl(value) {
  try { return ["https:", "http:"].includes(new URL(value).protocol); }
  catch { return false; }
}

async function sourceTextProblem(sources) {
  for (const source of sources) {
    let text = String(source.text || "").trim();
    if (!text) {
      try {
        const evidence = await fetchEvidence(source.url);
        if (!evidence.ok) return "Source fetch failed.";
        text = String(evidence.text || "").trim();
      } catch {
        return "Source fetch failed.";
      }
    }
    if (!text) return "Source text is empty.";
  }
  return null;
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
  if (String(article.title).includes("Dpartment")) {
    return "The headline contains Dpartment.";
  }
  if (!slugMatchesHeadline(article.slug, article.title)) {
    return "The slug does not match the headline.";
  }
  const materiality = materialityProblem(article);
  if (materiality) return materiality;
  const sourceProblem = await sourceTextProblem(sources);
  if (sourceProblem) return sourceProblem;
  if (article.image && (!article.image.alt || (media && !(await env.MEDIA.head(article.image.key))))) {
    return "The card needs a valid upload and alt text.";
  }
  return null;
}

async function withIndexNote(env, article) {
  const next = { ...article };
  delete next.searchCites;
  delete next.indexExcerpt;
  try {
    if (await indexHoldsRelated(env, next)) next.indexHoldsRelated = true;
  } catch {
    /* publish continues without the index sentence */
  }
  if (Array.isArray(next.sources)) {
    next.sources = next.sources.map(({ title, url, text }) => ({ title, url, ...(text ? { text } : {}) }));
  }
  return next;
}

// Publishes `article` as revision + 1, only if `revision` is still the newest saved revision. Records the
// site publish in the ledger as `identity` and asks GitHub to rebuild the site; a refused request is
// left pending for the cron to retry. Returns null when the story changed underneath.
export async function publishEdition(env, { slug, revision, article, identity }) {
  const published = await withIndexNote(env, article);
  const result = await env.DB.prepare(
    "INSERT INTO editions (slug, revision, published, content) SELECT ?, ?, 1, ? WHERE ? = COALESCE((SELECT MAX(revision) FROM editions WHERE slug = ?), 0)",
  ).bind(slug, revision + 1, JSON.stringify(published), revision, slug).run();
  if (!result.meta.changes) return null;
  await env.DB.prepare("UPDATE pipeline_items SET status = 'published_manual', updated_at = ? WHERE slug = ? AND status = 'drafted'")
    .bind(new Date().toISOString(), slug).run();
  const { ref } = await ledger.record(env, { kind: "site_publish", slug, revision: revision + 1, text: published.title,
    imageKey: published.image?.key, actor: identity.user, actorMethod: identity.method, decision: "approved", mode: "queue" });
  const deploy = await deployment(env);
  if (!deploy.queued) await settingsStore(env).set("pending_deploy", "1");
  return { revision: revision + 1, ref, deployment: deploy };
}
