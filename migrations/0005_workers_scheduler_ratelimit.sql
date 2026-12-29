-- P05: background worker observability, scheduler/worker heartbeats and
-- platform-level hashed rate-limit buckets. Applied after 0001-0004; never
-- rewrites them.

-- Claim/processing timestamps used by metrics (processing duration, last
-- successful run) and by dead-letter diagnostics.
ALTER TABLE research_jobs
  ADD COLUMN started_at timestamptz,
  ADD COLUMN finished_at timestamptz,
  ADD COLUMN last_error_code text;

ALTER TABLE outbox_events
  ADD COLUMN started_at timestamptz,
  ADD COLUMN finished_at timestamptz,
  ADD COLUMN last_error_code text;

CREATE INDEX research_jobs_claim_idx
  ON research_jobs (tenant_id, status, run_after, lease_expires_at);

CREATE INDEX outbox_events_claim_idx
  ON outbox_events (tenant_id, status, run_after, lease_expires_at, event_type);

-- ---------------------------------------------------------------------------
-- Worker / scheduler heartbeat (platform-level, no tenant data, no PII)
-- ---------------------------------------------------------------------------
CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY CHECK (length(btrim(worker_id)) > 0),
  service text NOT NULL CHECK (service IN ('worker', 'scheduler', 'dispatcher')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'stopped')),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  processed_count integer NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
  consecutive_errors integer NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0),
  last_error_code text,
  last_error_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Rate limit counters (platform-level). bucket_key is a SHA-256 digest of
-- scope + identifier + window; no raw IP address, actor id or user identifier
-- is stored.
-- ---------------------------------------------------------------------------
CREATE TABLE rate_limit_buckets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_key text NOT NULL UNIQUE CHECK (bucket_key ~ '^[a-f0-9]{64}$'),
  scope text NOT NULL CHECK (scope IN ('public', 'tenant', 'actor')),
  window_start timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX rate_limit_buckets_window_idx ON rate_limit_buckets (window_start);

REVOKE ALL ON TABLE worker_heartbeats FROM PUBLIC;
REVOKE ALL ON TABLE rate_limit_buckets FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Grants for the limited roles provisioned by scripts/db/roles.sql.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON worker_heartbeats TO autopilot_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO autopilot_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    GRANT SELECT ON worker_heartbeats TO autopilot_test;
    GRANT SELECT ON rate_limit_buckets TO autopilot_test;
  END IF;
END $$;
