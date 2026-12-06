// Only alternate rasterization is dynamically loaded, so none/stub deployments
// retain a kill switch for card generation without affecting posts or drafts.
export const renderers = {
  none: async () => null,
  stub: async ({ article }) => { console.log(`card requested for ${article.slug} (stub renderer, no image)`); return null; },
  dispatch: async ({ article, env }) => {
    const { rasterize } = await import("./card-wasm.mjs");
    const { bytes, alt } = await rasterize(article);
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

export async function attachGeneratedCard(env, article) {
  try {
    const generated = await renderCard(env, { article });
    if (generated) {
      article.image = generated;
      article.generatedCard = { key: generated.key, title: article.title, date: article.date };
    }
    return null;
  } catch {
    return "Dispatch card generation failed. The draft is saved; retry or upload a card.";
  }
}
