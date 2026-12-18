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
