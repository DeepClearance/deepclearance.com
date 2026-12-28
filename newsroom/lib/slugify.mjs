import { slugMatchesTitle } from "../pipeline/quality.mjs";

export function slugifyHeadline(title) {
  return String(title || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);
}

export function slugMatchesHeadline(slug, title) {
  const value = String(slug || "");
  const base = slugifyHeadline(title);
  if (!base) return false;
  if (value === base) return true;
  if (new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+$`).test(value)) return true;
  return slugMatchesTitle(value, title);
}
