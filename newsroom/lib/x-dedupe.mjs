import { digestsEqual, sha256Hex } from "./seal.mjs";

// One @deepclearance post, two places that can send it: this newsroom and The Bridge (Pagehive).
// Before either sends, it asks the other whether the same post is already approved, being sent, or
// sent there. Any match, no answer, or an answer it can't read holds the send for a person to check X.
// Nothing is shared but the question: each side answers from its own records.
//
// Same post = the same Deep Clearance dispatch link (deepclearance.com/dispatches/<slug>), at any
// age, or the same words once links, case, punctuation and spacing are stripped, within WINDOW_DAYS.
// The Bridge's social_publish and social_dupe_lookup carry a copy of fingerprint() and sameRecord().

export const WINDOW_DAYS = 30;
export const PEER_PATH = "/api/peer/x-dedupe";
const ACTIVE = new Set(["approved", "sending", "sent", "uncertain"]);
const dispatchLink = /deepclearance\.com\/dispatches\/([a-z0-9]+(?:-[a-z0-9]+)*)/i;

export function fingerprint(text, url) {
  const slug = `${url ?? ""} ${text ?? ""}`.match(dispatchLink)?.[1]?.toLowerCase() ?? null;
  const words = String(text ?? "").normalize("NFKC").replace(/https?:\/\/\S+/giu, " ")
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return { slug, words };
}

export function sameRecord(asked, record, now = Date.now()) {
  if (asked.slug && asked.slug === record.slug) return true;
  const recent = Date.parse(record.at) >= now - WINDOW_DAYS * 86400_000;
  return Boolean(asked.words) && asked.words === record.words && recent;
}

// The newsroom's own @deepclearance posts that still count: approved and waiting or in flight,
// scheduled, being sent, sent, or unclear. Held, failed, lapsed and rejected ones don't.
function state(outcome, distribution) {
  if (distribution === "posted") return "sent";
  if (distribution === "sending" || distribution === "uncertain") return distribution;
  if (outcome === null || outcome === "scheduled") return "approved";
  if (outcome === "posted") return "sent";
  return outcome === "uncertain" ? "uncertain" : null;
}

export async function localMatches(env, { text, url }, now = Date.now(), exceptSlug = null) {
  const asked = fingerprint(text, url);
  if (!asked.slug && !asked.words) return [];
  const cutoff = new Date(now - WINDOW_DAYS * 86400_000).toISOString();
  const { results } = await env.DB.prepare(
    "SELECT a.slug, a.revision, a.text, a.outcome, a.decided_at, d.status AS distribution FROM approvals a LEFT JOIN x_distribution d ON d.slug = a.slug WHERE a.kind = 'x_post' AND a.decision IN ('approved','auto') AND (a.decided_at >= ? OR d.status IN ('sending','posted','uncertain')) ORDER BY a.id DESC LIMIT 500",
  ).bind(cutoff).all();
  const matches = [];
  for (const row of results) {
    if (row.slug === exceptSlug) continue;
    const current = state(row.outcome, row.distribution);
    if (!current) continue;
    const mine = { ...fingerprint(row.text, null), slug: row.slug, at: row.decided_at };
    if (sameRecord(asked, mine, now)) matches.push({ ref: `${row.slug}@${row.revision}`, state: current, at: row.decided_at });
  }
  return matches;
}

// BRIDGE_PEER_DEDUPE = "off": the newsroom decides from its own records (and @deepclearance's recent posts on X)
// and never asks The Bridge, so a missing BRIDGE_DEDUPE_URL or BRIDGE_DEDUPE_SECRET holds nothing. Only the
// exact value "off" turns the Bridge lookup off; unset or anything else keeps it on.
export const bridgePeerOff = (env) => env.BRIDGE_PEER_DEDUPE === "off";

// GET /api/peer/x-dedupe?text=…&url=… with header x-dedupe-key: DEDUPE_PEER_KEY. Read-only.
export async function peerAuthorized(request, env) {
  const key = request.headers.get("x-dedupe-key") || "";
  return Boolean(env.DEDUPE_PEER_KEY && key) && digestsEqual(await sha256Hex(key), await sha256Hex(env.DEDUPE_PEER_KEY));
}

export async function peerLookup(request, env) {
  const params = new URL(request.url).searchParams;
  const text = (params.get("text") || "").slice(0, 4000);
  const url = (params.get("url") || "").slice(0, 500);
  if (!text && !url) return { status: 400, body: { ok: false, error: "Send text or url." } };
  return { status: 200, body: { ok: true, system: "newsroom", matches: await localMatches(env, { text, url }) } };
}

// Reads the other side's answer. Only a well-formed answer from that system counts; anything else is unclear.
export function verdictFrom(answer, system) {
  const valid = answer && answer.ok === true && answer.system === system && Array.isArray(answer.matches)
    && answer.matches.every((m) => m && typeof m.ref === "string" && ACTIVE.has(m.state));
  if (!valid) return { verdict: "unclear", reason: `The ${label(system)} gave an answer the duplicate check can't read.` };
  if (answer.matches.length) {
    const states = [...new Set(answer.matches.map((m) => m.state))].join(", ");
    return { verdict: "duplicate", reason: `The ${label(system)} already has this post (${states}).`, matches: answer.matches };
  }
  return { verdict: "clear", matches: [] };
}

const label = (system) => (system === "bridge" ? "Bridge" : "newsroom");

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

// Standard Webhooks signature, which the Bridge's signed webhook checks with the owner's signing secret.
export async function signWebhook(secret, id, timestamp, body) {
  const raw = Uint8Array.from(atob(String(secret).replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "v1," + b64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
}

// Asks The Bridge (its social_dupe_lookup webhook) before this newsroom sends. Fails closed.
export async function askBridge(env, { text, url }) {
  if (!env.BRIDGE_DEDUPE_URL || !env.BRIDGE_DEDUPE_SECRET) {
    return { verdict: "unclear", reason: "The Bridge duplicate check is not set up (BRIDGE_DEDUPE_URL, BRIDGE_DEDUPE_SECRET)." };
  }
  try {
    const body = JSON.stringify({ text, url, from: "newsroom" });
    const id = "msg_" + crypto.randomUUID().replace(/-/g, "");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await fetch(env.BRIDGE_DEDUPE_URL, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp,
        "webhook-signature": await signWebhook(env.BRIDGE_DEDUPE_SECRET, id, timestamp, body) },
      body,
    });
    if (!response.ok) return { verdict: "unclear", reason: `The Bridge did not answer the duplicate check (HTTP ${response.status}).` };
    return verdictFrom(await response.json(), "bridge");
  } catch {
    return { verdict: "unclear", reason: "The Bridge could not be reached for the duplicate check." };
  }
}
