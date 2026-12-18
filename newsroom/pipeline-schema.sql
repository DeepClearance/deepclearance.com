-- Apply after schema.sql and x-schema.sql. Idempotent; creates tables only.
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('feed','x')),
  url TEXT NOT NULL,
  url_hash TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT,
  published_at TEXT,
  seen_at TEXT NOT NULL,
  via TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','drafted','blocked','skipped','failed')),
  reason TEXT
);
CREATE INDEX IF NOT EXISTS leads_by_status ON leads (status, id);
CREATE INDEX IF NOT EXISTS leads_by_seen ON leads (seen_at);

-- One row per pipeline draft. Passing drafts are also unpublished editions the editor can open.
CREATE TABLE IF NOT EXISTS pipeline_items (
  slug TEXT PRIMARY KEY,
  lead_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('drafted','blocked','published','published_manual','posted','failed')),
  reasons TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Approved X posts waiting for a slot under the cadence limits.
CREATE TABLE IF NOT EXISTS scheduled_posts (
  slug TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  approval_id INTEGER NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Idempotent migration for Phase 1 Claim-to-Record Tier-1 intake.
-- Apply after pipeline-schema.sql:
--   npx wrangler d1 execute deep-clearance-newsroom --remote --file=claims-schema.sql
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outlet TEXT NOT NULL,
  claim_url TEXT NOT NULL,
  url_hash TEXT NOT NULL UNIQUE,
  claim_text TEXT NOT NULL,
  published_at TEXT,
  seen_at TEXT NOT NULL,
  entities TEXT,
  assertion TEXT,
  numbers TEXT,
  claim_type TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','queued','rejected','skipped','failed')),
  registry TEXT,
  record_url TEXT,
  record_sha256 TEXT,
  verdict TEXT,
  quote TEXT,
  reason TEXT,
  draft_slug TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS claims_by_status ON claims (status, id);
CREATE INDEX IF NOT EXISTS claims_by_seen ON claims (seen_at);
