# Deep Clearance Newsroom

The newsroom is a separate Cloudflare Worker. The editor key is sent once at sign-in and never stored in the browser; sign-in opens an 8-hour HttpOnly session cookie, and D1 keeps only its SHA-256. Sign out ends it. D1 stores append-only revisions, and R2 stores content-addressed cards. The website remains on GitHub Pages, and its build reads published editions only. A saved draft or an unpublished edit cannot replace the live edition. X copy stays in the editor and revision exports.

## Deploy once

1. In the Deep Clearance Cloudflare account, create a D1 database named `deep-clearance-newsroom` and an R2 bucket named `deep-clearance-newsroom-media`. Copy `wrangler.example.toml` to `wrangler.toml` and fill in the D1 ID.
2. From this directory, use authenticated Wrangler:

   ```sh
   npx wrangler d1 execute deep-clearance-newsroom --remote --file=schema.sql
   npx wrangler deploy
   npx wrangler d1 execute deep-clearance-newsroom --remote --file=x-schema.sql
   npx wrangler secret put EDITOR_TOKENS
   npx wrangler secret put BUILD_TOKEN
   npx wrangler secret put GITHUB_PUBLISH_TOKEN
   ```

   `x-schema.sql` must be applied before deploying: sign-in rate limiting and the approval ledger use its tables. Give each editor their own random key and store only its SHA-256 in `EDITOR_TOKENS`, for example `{"josh": "<sha256 hex>", "maya": "<sha256 hex>"}` (`printf %s "$KEY" | sha256sum`). Generate a separate random build key. Give the editor key to authorized publishers through the team's password manager. The GitHub publish token needs Actions write access scoped to `DeepClearance/deepclearance.com` so the Worker can dispatch `static.yml`. Keep the token in the Worker secret store.
3. In the website repository's Actions settings, add the Worker HTTPS origin as the `NEWSROOM_URL` variable and the build key as the `NEWSROOM_BUILD_TOKEN` secret. Merge the integration and verify a successful Pages deployment. If neither value is configured, the site builds using the existing repo articles. Once configured, a failed newsroom request aborts the build, leaving the last deployed site available.
4. Open the Worker origin, sign in, and save a draft. Preview it, add a source URL and an article card with alt text, then publish (or let a named approver approve it; see Queue below). The newsroom reports whether GitHub queued the update. Verify the Pages run and article URL. If dispatch failed, the cron retries it; **Retry site update** forces it after checking the GitHub integration.

## Corrections and export

Open the same dispatch, add a dated correction, and publish. The URL stays the same. Saving a draft leaves the last published version live. The website includes a feed at `/dispatches/rss.xml`.

**Export revisions** saves the full article history, including unpublished edits. Keep it private. For a rebuild, also take a D1 SQL export and back up the original R2 objects with their exact keys and content types. Restore the SQL into an empty D1 database, restore those objects to R2, then point the Worker at both restored bindings. Rotate credentials separately from the backup. The Git repository contains the editor, schema, Worker and website integration.

## Direct X publishing

The newsroom connects to X itself with OAuth 2.0 authorization code and PKCE (S256), the same flow as Pagehive: authorize at `https://x.com/i/oauth2/authorize`, token at `https://api.x.com/2/oauth2/token` with HTTP Basic client authentication, scopes `tweet.read tweet.write users.read media.write offline.access`. No third-party posting app is involved.

Use the existing Deep Clearance X developer app; do not create a new one. In its User authentication settings (OAuth 2.0, confidential client, Read and write), add the newsroom callback as a redirect URI. Approvers see the exact URL under **X account** in the newsroom:

```
https://<newsroom origin>/oauth/x/callback
```

The newsroom builds the redirect URI from the origin the editor is opened on plus `/oauth/x/callback`, so register the exact origin editors use (for the current Worker, `https://deep-clearance-newsroom.securesovereigns.workers.dev/oauth/x/callback`). Then set these Worker secrets:

- `X_CLIENT_ID` and `X_CLIENT_SECRET` from that app
- `X_TOKEN_KEY`, 32 random bytes, base64 (`openssl rand -base64 32`)
- `X_ACCOUNT_ID` (recommended), the numeric ID of the Deep Clearance account. It pins the connection: Connect X refuses any other account and keeps the existing connection.

Set `X_APPROVERS` to the people who may approve X posts and connect X (Access emails or `EDITOR_TOKENS` names). The shared `EDITOR_TOKEN`, if kept, can never approve or connect.

Re-apply `x-schema.sql` before deploying this version (`npx wrangler d1 execute deep-clearance-newsroom --remote --file=x-schema.sql`); it only creates missing tables (`x_oauth_state`, `x_connection`, `editor_sessions`).

**Connect X.** Sign in to the newsroom as a named approver, choose **Connect X** under X account, and authorize the Deep Clearance account on X. X returns to `/oauth/x/callback`; the newsroom checks the single-use state (10-minute expiry, bound to the approver and their browser), exchanges the code, confirms the account with `GET /2/users/me`, seals the refresh token in D1 and shows **Connected as @account**. The approver's session cookie survives the round trip, so they land back signed in. Connecting never posts, approves or schedules anything, and does not change the posting mode. Errors are shown in the editor.

**Where the refresh token lives.** X refresh tokens are single-use: each refresh returns a new one that must be saved before the next call. Options considered:
- Worker secret only: cannot be rewritten by the Worker itself without a Cloudflare API token that can edit Workers, which would give the editor host far more power than it needs, and each secret update redeploys the Worker.
- Workers KV: eventually consistent, so two isolates can read a stale, already-used token and break the connection.
- **D1, sealed (chosen):** strongly consistent like the rest of the newsroom, rotation is a single upsert, and the value is AES-256-GCM encrypted under the Worker secret `X_TOKEN_KEY`, so D1 rows and SQL exports never contain the token. Losing `X_TOKEN_KEY` only means connecting again; leaking a D1 export without the key reveals nothing.

To reconnect (new account authorization, revoked access, or a lost `X_TOKEN_KEY`), choose **Reconnect X**. It is refused while a post is sending.

Legacy: a deployment authorized before Connect X existed may still have an `X_REFRESH_TOKEN` secret. It is used only as a seed until the first rotation or the first Connect X, and the editor labels it as a legacy secret. After connecting from the newsroom it can be deleted (`npx wrangler secret delete X_REFRESH_TOKEN`).

## Duplicate check with The Bridge

@deepclearance posts can be planned and sent from two places: this newsroom and The Bridge (the private Pagehive site). Before either one sends, it asks the other whether the same post is already approved, being sent, sent, or unclear there. A match holds the send. So does no answer, an error, or an answer it can't read: the post is not sent, and a person checks @deepclearance on X before approving it again. Each side answers from its own records; nothing else is shared.

"Same post" means the same Deep Clearance dispatch link (`deepclearance.com/dispatches/<slug>`), at any age, or the same words once links, case, punctuation and spacing are stripped, within 30 days (`lib/x-dedupe.mjs`; The Bridge carries a copy of the same rules).

- **Newsroom asks The Bridge** in `sendPost`, after it claims the send and before it contacts X, for every path (approve now, the scheduled cron, auto mode). The question is a Standard Webhooks-signed POST to The Bridge function `social_dupe_lookup`. A held post is recorded as `held` in the ledger and `failed` in `x_distribution`, so it can be approved again after the check.
- **The Bridge asks the newsroom** in `social_publish` with `GET /api/peer/x-dedupe?text=…&url=…` and header `x-dedupe-key`. That route is read-only and counts failed keys like a failed sign-in.

**Switch.** The check runs only when `DEDUPE_ENABLED = "true"` in `wrangler.toml` (default `"false"`). With the switch off, the newsroom sends without asking The Bridge, as before this check. With it on, the fail-closed rules above apply: missing keys, no answer or an unreadable answer hold the send. Josh, 2026-12-09 15:38 Paramaribo: "Put the duplicate check behind a switch; turn it on once the keys are set". To turn it on: set the three secrets below on both sides, change `DEDUPE_ENABLED` to `"true"`, and redeploy. The Bridge has its own switch on its side, also off by default. The peer endpoint `/api/peer/x-dedupe` answers The Bridge whether the switch is on or off, and always needs `DEDUPE_PEER_KEY`.

Set these Worker secrets:

- `BRIDGE_DEDUPE_URL`: the webhook address of The Bridge function `social_dupe_lookup` (owner's agent adds it with Pagehive `update_function` `on: [{ webhook: "newsroom", verify: "standard", mode: "wait" }]`; the address is shown once).
- `BRIDGE_DEDUPE_SECRET`: a Standard Webhooks signing secret, `whsec_` + base64 of 32 random bytes (`echo whsec_$(openssl rand -base64 32)`). Paste the same value on The Bridge under Incoming webhooks for `social_dupe_lookup`.
- `DEDUPE_PEER_KEY`: a random key (`openssl rand -hex 32`). Paste the same value as the key of The Bridge integration `newsroom_dedupe` on /hive.

No schema change: the check reads `approvals`, `x_distribution` and nothing new.

**Without The Bridge.** `BRIDGE_PEER_DEDUPE = "off"` (in `wrangler.toml`) skips the Bridge lookup. With `DEDUPE_ENABLED = "true"` the newsroom then holds a send only when its own ledger already has the same post (another slug, same words within 30 days, approved, sending or sent) or when @deepclearance's last 100 posts on X already contain it (same Dispatch link or same words, links expanded; this read is best effort and never blocks a send if X refuses it). `BRIDGE_DEDUPE_URL` and `BRIDGE_DEDUPE_SECRET` are not needed. Any other value asks The Bridge as before.

## Live feed for The Bridge

`GET /api/peer/x-feed` returns the last 50 @deepclearance posts, newest first, for The Bridge's private `/b/deepclearance` page: `{generated_at, posts:[{id, status, posted_at, text, url, x_post_id, image_url}]}`. Only posts already sent to X are listed; approved posts still waiting for a slot are left out. `status` is always `posted`, and `url` and `x_post_id` are set. `id` is the approval ref. `image_url` is always `null`: cards sit behind the editor sign-in.

It uses the duplicate check's peer auth: header `x-dedupe-key` against `DEDUPE_PEER_KEY`, constant-time compare. A missing or wrong key, or no `DEDUPE_PEER_KEY` configured, is 401 and counts as a failed sign-in. Read-only: it reads `approvals` and `x_distribution`, writes nothing, and returns no approver, note or hash. No schema change.

## Dispatch cards

With `CARD_RENDERER = "dispatch"`, passing pipeline drafts and manually saved drafts with a headline get a branded 1200 × 630 PNG and alt text in the same draft revision. The PNG uses the Dispatch layout with the white lockup, red seam and halftone wave. Its headline and source come from the saved draft. Editors can upload a rights-cleared PNG or JPEG up to 2 MB as story artwork, classify it as a photo or illustration, and provide a visible credit and an accessible description. When no artwork is supplied, the inset is decorative, not a simulated scene or map. The artwork file itself is not included in the published feed. Saving an existing draft without an image adds a card. Changes to the headline, date, source or story artwork refresh auto-generated cards when saved; manual uploads are kept. If generation fails, the draft is still saved with a warning. No card action publishes to the website or X.

Run `npm ci` from the repository root before deploying the Worker, and set `CARD_RENDERER` in the **live** Worker configuration; the example file does not change existing deployments. For rollout, leave queue mode and the X switches unchanged, save one unpublished Dispatch, and verify its PNG and alt text in the private preview. Disable generation with `CARD_RENDERER = "none"`. Previously attached cards stay on their saved revisions.

`pipeline/card-assets/inter-dispatch.bin` is a static bold build of the repository's Inter Latin font (OFL in `public/fonts/inter/LICENSE.txt`); `lockup-white.bin` is the existing white lockup PNG. The files use Wrangler's binary module extension.

## Approval ledger

Every website publish and every X decision is appended to the `approvals` table (deletes are blocked by a trigger): who (Access email or key name), when (UTC, shown in Paramaribo time), the exact X text and its SHA-256, the revision and the outcome. **Export approval ledger** downloads it as lines in the fleet's `holds.md` APPROVAL format. **Quality report** shows approvals as drafted, approvals after edits and rejections per day, for the first-week review.

## Access

Create a Cloudflare Access self-hosted application for the Worker's hostname, allow only named emails, and set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (the application's AUD tag). The Worker verifies the `Cf-Access-Jwt-Assertion` header itself. With Access in front, editors leave the key field empty. Failed sign-ins are limited to `AUTH_MAX_FAILURES` per IP per 10 minutes.

## Tests

`npm test` (Node 22.5 or newer for `node:sqlite`). Every X, Access and network call is mocked; the tests fail on any unexpected request.

Any editor can open a saved Dispatch and choose **Preview saved X draft**. It shows the saved revision, final X text, planned destination, attached card and alt text (or a no-image notice), and source links for editorial review. This preview is read-only: it performs no approval or publication.

**Approving is the one publishing step.** A named approver opens the saved Dispatch and chooses **Review X post**. It shows the newest saved revision (a draft or a published edition), the exact X text with its link (the link counts as 23 characters against 280), and the card. Save edits first; unsaved edits are not included. **Approve and publish** then:

1. publishes that revision to the website if it is not published yet, with the same checks as **Publish to website** (headline, summary, date, article, valid sources, complete corrections, card alt text), a `site_publish` ledger row in the approver's name, and a site rebuild request (retried by the cron if GitHub refuses it);
2. writes the X approval to the ledger before anything is sent;
3. posts to X at once if that edition is already live and the cadence gate is open, or else schedules it. The cron sends a scheduled post as soon as the page shows that revision and the gate opens, with no second click. The approval lapses only if a newer edition replaces the approved one first.

**Reject** records the decision and publishes nothing. **Publish to website** stays available for corrections and pages that need no X post. When the post goes out, the newsroom checks the intended X account, attaches the card and alt text, and records the confirmed post ID.

One active send is permitted across the newsroom to serialize credential rotation. A definite failure can be reviewed and retried. A timeout, ambiguous response, or interrupted Worker can leave an uncertain or sending record. Pause publishing and verify the account before recovery. If a post exists, reconcile the record to `posted` with its ID. Mark it `failed` only when the operator has verified that X did not publish the post. Never clear a sending record while a request may still be active.

## Pipeline (monitor, draft, queue, post)

A cron trigger (`*/6 * * * *`) runs `pipeline/run.mjs`:

1. **Monitor.** Fetches every primary-source feed in `config/sources.json` (Federal Reserve, SEC, CFTC, OCC, CFPB, FTC, DOJ, Federal Register rules, GAO, CBO, BIS, ECB, Bank of England), and one fast lead account per run when `X_BEARER_TOKEN` is set. Lead accounts are discovery only: a post becomes a lead only if it links to an allowed primary-source domain (`primaryDomains`), and the lead is that source, never the post. Items older than `leadMaxAgeHours` are ignored.
2. **Dedup.** Same URL (tracking parameters, `www.` and trailing slash ignored) or a near-identical title within 48 hours is dropped.
3. **Draft.** Up to `draftsPerRun` new leads per run. The source is fetched and recorded (URL, HTTP status, fetch time, SHA-256 of the bytes). `LLM_PROVIDER=workers-ai` calls the Worker AI binding with `LLM_MODEL` and does not use a key. The other providers use secret `LLM_API_KEY`. The model returns a Dispatch and an X copy with a claim table. **Without a configured model nothing is drafted.** The prompt follows the adopted charter and writes no taglines.
   Routine notices are dropped before they become leads and again before drafting and auto-publishing (pipeline/quality.mjs): statistics release announcements (/statistics/announcements/), pre-release access lists, range firing times, periodic transparency returns (travel, expenses, hospitality, gifts, meetings, appointment rules, gender pay gap), and links to a site homepage. Drafts with a blank, punctuation-only or placeholder title ("...", "Untitled") are blocked, a leading ":" is stripped from titles, and X copy that links to a homepage is blocked. The dispatch slug is the model's slug only when every word of it is in the headline; otherwise it is made from the headline.
4. **Guardrails.** A draft is kept only when every claim cites a fetched primary source and its quote appears verbatim in that source, no blocklisted term appears (`blocklist` plus `BLOCKLIST_JSON`), and the X post fits 280 weighted characters with its link. Failing drafts are listed as blocked with reasons and never become editions.
5. **Queue.** Passing drafts are unpublished editions with their claim and evidence table shown in the editor. A named approver reviews the draft with **Review X post** and approves or rejects the exact text. Approval publishes the website edition (ledger row) and records the X approval (ledger row); the X post goes out once that page is live and the cadence gate is open. Until then it is **scheduled** and the cron sends it, as long as no newer edition has replaced the approved one.
6. **Cadence gate** (`config/cadence.json`, override with `CADENCE_JSON`): `postsPerDay` (rolling 24 h), `minGapMinutes`, `maxPerHour` (never above the hard cap of 6), `quietHoursUtc` and `peakWindowsUtc` (auto only; off-peak gap x `offPeakGapMultiplier`). Defaults: 60/day (Kalshi/Polymarket parity, about 60 originals a day each), 20-minute minimum gap, 6/hour, no quiet hours (quietHoursUtc [0, 0]) and no off-peak slowdown (offPeakGapMultiplier 1). With the 6-minute cron this posts about every 24 minutes around the clock, about 60 a day (changed 2026-12-17; before that a 10-minute cron, quiet hours 04-09 UTC and off-peak doubling gave about 45 a day and a 5-hour overnight gap).
7. **Deploys** are debounced to one Pages run per `deployMinGapMinutes`.

Apply the pipeline tables once: `npx wrangler d1 execute deep-clearance-newsroom --remote --file=pipeline-schema.sql`.

### Posting mode and kill switch

- **Queue (default, and the only active mode).** Every X post needs a named approver's decision, recorded in the ledger. Per holds.md A-20261126-DC-AUTOPOST-QUEUE, Josh approves each post for the first week.
- **Automatic (built, off).** Only when **both** Worker vars are set by the owner: `POSTING_MODE = "auto"` **and** `AUTO_POSTING_ENABLED = "true"`. Any other value means queue. In auto mode the cron publishes one passing draft at a time within the daily target (only drafts younger than `draftMaxAgeHours` and made after the `AUTO_DRAFTS_AFTER` var), waits for the edition to be live, and posts it inside the cadence gate, writing `site_publish` and `x_post` ledger rows with decision `auto`. To switch: review the Quality report, change both vars in `wrangler.toml` (or the dashboard), and `npx wrangler deploy`. To switch back, set either var back.
- **Kill switch.** Any signed-in editor can press **Stop all X posting** (stored in D1); only a named approver can resume. `POSTING_KILL_SWITCH = "on"` stops posting regardless of the button. Monitoring and drafting continue; nothing is sent, scheduled posts wait.

### Week-one quality review

**Quality report** (`/api/editor/quality`) gives per day: approved as drafted, approved after the X copy was edited (drafted text hash differs from approved text hash), rejected, automatic posts, posted. `approvalRate` = approved as drafted / all decisions. **Export approval ledger** gives the same decisions as holds.md lines.

### Cards

`CARD_RENDERER = "none"` (default) posts without a card; X shows the site's link preview. `"stub"` is a wiring placeholder that never produces an image. A real renderer implements `({ article, claims, env }) => { key, alt } | null` in `pipeline/cards.mjs`, storing its image in R2 first.
