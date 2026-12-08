import { sha256Hex } from "./seal.mjs";

// Editor sessions: a random token in a short-lived HttpOnly cookie, so a signed-in editor stays signed
// in across the Connect X round trip without the editor key ever touching browser storage. D1 keeps
// only the token's SHA-256, with the identity it was issued to (method kept, so a shared-key session
// still cannot approve).
const COOKIE = "__Host-dc_session";
export const SESSION_TTL_MS = 8 * 3600_000;

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

const setCookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

export async function createSession(env, identity, now = Date.now()) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("DELETE FROM editor_sessions WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare("INSERT INTO editor_sessions (token_hash, user, method, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), identity.user, identity.method, now + SESSION_TTL_MS).run();
  return setCookie(token, SESSION_TTL_MS / 1000);
}

export async function sessionIdentity(request, env, now = Date.now()) {
  const token = readCookie(request, COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare("SELECT user, method, expires_at FROM editor_sessions WHERE token_hash = ?")
    .bind(await sha256Hex(token)).first();
  if (!row || row.expires_at <= now) return null;
  return { user: row.user, method: row.method, via: "session" };
}

export async function endSession(request, env) {
  const token = readCookie(request, COOKIE);
  if (token) await env.DB.prepare("DELETE FROM editor_sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  return setCookie("", 0);
}
