import { canApprove } from "./auth.mjs";
import { seal, sha256Hex, unseal } from "./seal.mjs";
import { settingsStore } from "../pipeline/settings.mjs";
import { readCookie } from "./session.mjs";
import { clientAuth, fetchX, storeRefreshToken, xConnection } from "./x-publish.mjs";

// Connect X: OAuth 2.0 authorization code with PKCE, run from the newsroom itself (same preset as
// Pagehive). A named approver starts it from the editor; X sends the browser back to CALLBACK_PATH,
// where the code is exchanged and the refresh token is sealed in D1. Nothing here posts.
export const CALLBACK_PATH = "/oauth/x/callback";
export const AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const SCOPES = "tweet.read tweet.write users.read media.write offline.access";
const COOKIE = "__Host-dc_x_oauth";
const STATE_TTL_MS = 10 * 60_000;

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const verifierLabel = (stateHash) => `x_oauth:${stateHash}`;

const cookie = (request) => readCookie(request, COOKIE);

// Editor API, signed in. Returns the X authorization URL for the browser to open.
export async function startConnect(request, env, identity) {
  const reply = (body, status, headers = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
  if (!canApprove(identity, env)) return reply({ error: "Only a named approver listed in X_APPROVERS can connect X." }, 403);
  if (!(await xConnection(env)).clientReady) {
    return reply({ error: "Set X_CLIENT_ID, X_CLIENT_SECRET and X_TOKEN_KEY on the Worker before connecting X." }, 409);
  }
  const now = Date.now();
  const state = random();
  const verifier = random();
  const browser = random();
  const stateHash = await sha256Hex(state);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const redirectUri = new URL(CALLBACK_PATH, request.url).href;
  const sealed = await seal(env.X_TOKEN_KEY, verifier, verifierLabel(stateHash));
  await env.DB.prepare("DELETE FROM x_oauth_state WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO x_oauth_state (state_hash, verifier_iv, verifier_ciphertext, browser_hash, editor, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(stateHash, sealed.iv, sealed.ciphertext, await sha256Hex(browser), identity.user, redirectUri, now + STATE_TTL_MS).run();
  const authorizeUrl = new URL(AUTHORIZE_URL);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code", client_id: env.X_CLIENT_ID, redirect_uri: redirectUri, scope: SCOPES,
    state, code_challenge: challenge, code_challenge_method: "S256",
  });
  return reply({ authorizeUrl: authorizeUrl.href, redirectUri }, 200, {
    "set-cookie": `${COOKIE}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_MS / 1000}`,
  });
}

// Top-level browser redirect from X. Authority comes from the single-use state, bound to the editor
// who started it and to their browser (cookie). The editor shows the outcome from the query string; the
// approver's editor session cookie is untouched, so they are still signed in when they land back.
// What X said when the last Connect X attempt failed: the step, HTTP status and X's own error code and
// description. Never a token, code, verifier or secret. Shown by GET /api/editor/x-connection as lastError.
export const LAST_ERROR_KEY = "x_connect_error";

async function noteFailure(env, reason, step, response, thrown = null) {
  let body = null;
  try { body = await response?.json(); } catch { /* not JSON */ }
  const text = (value) => (typeof value === "string" ? value.slice(0, 300) : undefined);
  await settingsStore(env).set(LAST_ERROR_KEY, JSON.stringify({
    at: new Date().toISOString(), reason, step, status: response ? response.status : null,
    error: text(body?.error ?? body?.title), description: text(body?.error_description ?? body?.detail) ?? (response ? undefined : thrown ? `The request to X failed: ${thrown.name}: ${thrown.message}`.slice(0, 300) : "No usable answer from X."),
  })).catch(() => {});
}

export async function connectCallback(request, env) {
  const params = new URL(request.url).searchParams;
  const back = (query) => new Response(null, { status: 303, headers: {
    location: `/?${query}`, "cache-control": "no-store", "referrer-policy": "no-referrer",
    "set-cookie": `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
  } });
  const fail = (reason) => back(`x_error=${reason}`);
  const state = params.get("state");
  if (!state) return fail("state");
  const stateHash = await sha256Hex(state);
  const pending = await env.DB.prepare("DELETE FROM x_oauth_state WHERE state_hash = ? RETURNING *").bind(stateHash).first();
  if (!pending) return fail("state");
  if (pending.expires_at <= Date.now()) return fail("expired");
  if (await sha256Hex(cookie(request)) !== pending.browser_hash) return fail("browser");
  if (params.get("error")) return fail("denied");
  const code = params.get("code");
  if (!code) return fail("state");
  if (await env.DB.prepare("SELECT 1 FROM x_distribution WHERE status = 'sending'").first()) return fail("busy");

  const verifier = await unseal(env.X_TOKEN_KEY, { iv: pending.verifier_iv, ciphertext: pending.verifier_ciphertext }, verifierLabel(stateHash));
  const exchange = await fetchX("/oauth2/token", {
    method: "POST",
    headers: { authorization: clientAuth(env), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: pending.redirect_uri, code_verifier: verifier, client_id: env.X_CLIENT_ID }),
  }).catch((error) => error);
  if (exchange instanceof Error) { await noteFailure(env, "exchange", "token", null, exchange); return fail("exchange"); }
  if (!exchange.ok) { await noteFailure(env, "exchange", "token", exchange); return fail("exchange"); }
  const tokens = await exchange.json();
  if (!tokens.access_token) { await noteFailure(env, "exchange", "token-no-access-token", null); return fail("exchange"); }
  if (!tokens.refresh_token) { await noteFailure(env, "offline", "token-no-refresh-token", null); return fail("offline"); }
  const who = await fetchX("/users/me", { headers: { authorization: `Bearer ${tokens.access_token}` } }).catch(() => null);
  const account = who?.ok ? (await who.json()).data : null;
  if (typeof account?.id !== "string" || !/^\d+$/.test(account.id)) { await noteFailure(env, "account", "users-me", who); return fail("account"); }
  if (env.X_ACCOUNT_ID && account.id !== env.X_ACCOUNT_ID) { await noteFailure(env, "wrong-account", "users-me", null); return fail("wrong-account"); }

  await storeRefreshToken(env, tokens.refresh_token);
  await env.DB.prepare(
    "INSERT INTO x_connection (id, account_id, username, connected_by, connected_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, username = excluded.username, connected_by = excluded.connected_by, connected_at = excluded.connected_at",
  ).bind(account.id, typeof account.username === "string" ? account.username.slice(0, 50) : null, pending.editor, new Date().toISOString()).run();
  await settingsStore(env).set(LAST_ERROR_KEY, "null").catch(() => {});
  return back("x=connected");
}
