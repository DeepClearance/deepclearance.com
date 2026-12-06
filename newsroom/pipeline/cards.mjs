// Only alternate rasterization is dynamically loaded, so none/stub deployments
// retain a kill switch for card generation without affecting posts or drafts.
export const renderers = {
  none: async () => null,
  stub: async ({ article }) => { console.log(`card requested for ${article.slug} (stub renderer, no image)`); return null; },
  dispatch: async ({ article, env }) => {
    const { rasterize } = await import("./card-wasm.mjs");
    let artwork = null;
    if (article.cardArtwork) {
      const object = await env.MEDIA.get(article.cardArtwork.key);
      const contentType = object?.httpMetadata?.contentType;
      if (!["image/png", "image/jpeg"].includes(contentType)) throw new Error("Story artwork not found or unsupported.");
      if (object.size > 2_000_000) throw new Error("Story artwork exceeds 2 MB.");
      const bytes = await object.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > 2_000_000) throw new Error("Story artwork exceeds 2 MB.");
      artwork = { ...article.cardArtwork, bytes, contentType };
    }
    const { bytes, alt } = await rasterize(article, artwork);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const key = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") + ".png";
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: "image/png" } });
    return { key, alt };
  },
};

export async function renderCard(env, input) {
  const renderer = renderers[env.CARD_RENDERER || "none"];
  if (!renderer) throw new Error("Unknown CARD_RENDERER.");
  return renderer({ ...input, env });
}

export function cardInputs(article) {
  const firstSource = article.sources?.find(source => {
    try { return /^https?:$/.test(new URL(source.url).protocol); } catch { return false; }
  });
  return JSON.stringify([article.title, article.date, firstSource?.title, firstSource?.url,
    article.cardArtwork?.key, article.cardArtwork?.kind, article.cardArtwork?.credit, article.cardArtwork?.description]);
}

export async function attachGeneratedCard(env, article) {
  try {
    const generated = await renderCard(env, { article });
    if (generated) {
      article.image = generated;
      article.generatedCard = { key: generated.key, inputs: cardInputs(article) };
    }
    return null;
  } catch {
    return "Dispatch card generation failed. The draft is saved; retry or upload a card.";
  }
}
