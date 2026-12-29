-- P04: evidence contract persistence, RBAC identities/API keys, transactional
-- outbox and role separation. Applied after 0001-0003; never rewrites them.
-- Every tenant-owned table keeps composite (id, tenant_id) references, RLS
-- with NULLIF(current_setting('app.tenant_id', true), '') and privilege grants
-- for the limited application role (non-owner, NOBYPASSRLS).

-- ---------------------------------------------------------------------------
-- 1. Evidence contract columns on research_evidence (mapping existing rows)
-- ---------------------------------------------------------------------------
ALTER TABLE research_evidence
  ADD COLUMN evidence_id text,
  ADD COLUMN source_url text,
  ADD COLUMN canonical_url text,
  ADD COLUMN captured_at timestamptz,
  ADD COLUMN content_fingerprint text,
  ADD COLUMN exact_excerpt text,
  ADD COLUMN actor text,
  ADD COLUMN evidence_class text,
  ADD COLUMN related_type text,
  ADD COLUMN related_id text,
  ADD COLUMN evidence_integrity jsonb,
  ADD COLUMN contract_version text;

ALTER TABLE research_evidence
  ADD CONSTRAINT research_evidence_evidence_class_ck
    CHECK (evidence_class IS NULL OR evidence_class IN (
      'FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING')),
  ADD CONSTRAINT research_evidence_related_type_ck
    CHECK (related_type IS NULL OR related_type IN ('statistic','opportunity','backlink','backlink_check')),
  ADD CONSTRAINT research_evidence_fingerprint_ck
    CHECK (content_fingerprint IS NULL OR content_fingerprint ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT research_evidence_integrity_ck
    CHECK (evidence_integrity IS NULL OR (
      jsonb_typeof(evidence_integrity) = 'object'
      AND evidence_integrity->>'algorithm' = 'sha256'
      AND evidence_integrity->>'digest' ~ '^[a-f0-9]{64}$')),
  ADD CONSTRAINT research_evidence_contract_rules_ck
    CHECK (evidence_class IS NULL OR (
      verification_result IN ('pass','partial','fail','not_verified')
      AND (
        (evidence_class = 'MISSING'
          AND extracted_value IS NULL AND verified_value IS NULL
          AND verification_result = 'not_verified')
        OR (evidence_class <> 'MISSING'
          AND exact_excerpt IS NOT NULL AND length(btrim(exact_excerpt)) > 0
          AND (evidence_class <> 'FACT_VERIFIED'
            OR (verification_result IN ('pass','partial')
              AND verified_value IS NOT NULL AND length(btrim(verified_value)) > 0))
          AND (evidence_class <> 'MODEL_INFERENCE' OR verification_result <> 'pass')
          AND (evidence_class NOT IN ('PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE')
            OR extracted_value IS NOT NULL OR verified_value IS NOT NULL))
      )
    ));

CREATE UNIQUE INDEX research_evidence_tenant_evidence_id_uniq
  ON research_evidence (tenant_id, evidence_id) WHERE evidence_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. evidence_records: first-class storage for the evidence/1.0.0 contract
-- ---------------------------------------------------------------------------
CREATE TABLE evidence_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  evidence_id text NOT NULL CHECK (length(btrim(evidence_id)) > 0),
  source_url text NOT NULL CHECK (
    source_url ~ '^https://' AND source_url !~ '^https://[^/@]+@'),
  canonical_url text NOT NULL CHECK (
    canonical_url ~ '^https://' AND canonical_url !~ '^https://[^/@]+@'),
  captured_at timestamptz NOT NULL,
  content_fingerprint text NOT NULL CHECK (content_fingerprint ~ '^[a-f0-9]{64}$'),
  evidence_type text NOT NULL CHECK (evidence_type IN (
    'HTTP_RESPONSE','HTML_EXCERPT','ANCHOR_PRESENT','ANCHOR_ABSENT','CANONICAL_TAG',
    'TARGET_LINK_TOUCH','STATISTIC_SOURCE_EXCERPT','PROVIDER_REPORT',
    'OPERATOR_NOTE','MODEL_EXTRACTION')),
  exact_excerpt text,
  evidence_class text NOT NULL CHECK (evidence_class IN (
    'FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING')),
  extracted_value jsonb,
  verified_value jsonb,
  verification_method text NOT NULL CHECK (length(btrim(verification_method)) > 0),
  verification_version text NOT NULL CHECK (length(btrim(verification_version)) > 0),
  verification_result text NOT NULL CHECK (verification_result IN (
    'pass','partial','fail','not_verified')),
  actor text NOT NULL CHECK (length(btrim(actor)) > 0),
  related_type text NOT NULL CHECK (related_type IN (
    'statistic','opportunity','backlink','backlink_check')),
  related_id text NOT NULL CHECK (length(btrim(related_id)) > 0),
  evidence_integrity jsonb NOT NULL CHECK (
    jsonb_typeof(evidence_integrity) = 'object'
    AND evidence_integrity->>'algorithm' = 'sha256'
    AND evidence_integrity->>'digest' ~ '^[a-f0-9]{64}$'),
  contract_version text NOT NULL DEFAULT 'evidence/1.0.0'
    CHECK (length(btrim(contract_version)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, evidence_id),
  CHECK (evidence_class <> 'MISSING'
    OR (extracted_value IS NULL AND verified_value IS NULL AND verification_result = 'not_verified')),
  CHECK (evidence_class = 'MISSING'
    OR (exact_excerpt IS NOT NULL AND length(btrim(exact_excerpt)) > 0)),
  CHECK (evidence_class <> 'FACT_VERIFIED'
    OR (verification_result IN ('pass','partial') AND verified_value IS NOT NULL)),
  CHECK (evidence_class <> 'MODEL_INFERENCE' OR verification_result <> 'pass'),
  CHECK (evidence_class NOT IN ('PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE')
    OR extracted_value IS NOT NULL OR verified_value IS NOT NULL),
  CHECK (extracted_value IS NULL OR jsonb_typeof(extracted_value) IN ('string','number')),
  CHECK (verified_value IS NULL OR jsonb_typeof(verified_value) IN ('string','number'))
);

CREATE INDEX evidence_records_related_idx
  ON evidence_records (tenant_id, related_type, related_id, created_at);

-- ---------------------------------------------------------------------------
-- 3. RBAC: tenant-bound actors and hashed API keys
-- ---------------------------------------------------------------------------
CREATE TABLE tenant_actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  role text NOT NULL CHECK (role IN ('operator','reviewer')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE actor_api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  actor_id uuid NOT NULL,
  label text NOT NULL DEFAULT '',
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  key_hint text NOT NULL CHECK (length(key_hint) >= 4),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_used_at timestamptz,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (actor_id, tenant_id) REFERENCES tenant_actors(id, tenant_id)
);

CREATE INDEX actor_api_keys_actor_idx ON actor_api_keys (tenant_id, actor_id);

-- ---------------------------------------------------------------------------
-- 4. Transactional outbox + append-only event audit history
-- ---------------------------------------------------------------------------
CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  event_type text NOT NULL CHECK (length(btrim(event_type)) > 0),
  aggregate_type text NOT NULL CHECK (length(btrim(aggregate_type)) > 0),
  aggregate_id text NOT NULL CHECK (length(btrim(aggregate_id)) > 0),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','completed','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  run_after timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (status <> 'completed' OR completed_at IS NOT NULL),
  CHECK (status <> 'processing' OR locked_by IS NOT NULL)
);

CREATE INDEX outbox_events_tenant_status_idx
  ON outbox_events (tenant_id, status, run_after);

CREATE TABLE outbox_event_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  outbox_id uuid NOT NULL,
  action text NOT NULL CHECK (length(btrim(action)) > 0),
  from_status text,
  to_status text NOT NULL CHECK (to_status IN ('pending','processing','completed','dead')),
  actor text NOT NULL CHECK (length(btrim(actor)) > 0),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (outbox_id, tenant_id) REFERENCES outbox_events(id, tenant_id)
);

CREATE INDEX outbox_event_history_event_idx
  ON outbox_event_history (tenant_id, outbox_id, created_at);

-- ---------------------------------------------------------------------------
-- 5. Row Level Security for the new tenant-owned tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'evidence_records','tenant_actors','actor_api_keys',
    'outbox_events','outbox_event_history']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- API-key authentication must resolve an identity before the tenant is known.
-- The lookup policy only exposes the single row whose key_hash was supplied;
-- every other row still requires app.tenant_id.
CREATE POLICY api_key_lookup ON actor_api_keys FOR SELECT
  USING (key_hash = NULLIF(current_setting('app.lookup_key_hash', true), ''));
CREATE POLICY api_key_actor_lookup ON tenant_actors FOR SELECT
  USING (id IN (
    SELECT k.actor_id FROM actor_api_keys k
    WHERE k.key_hash = NULLIF(current_setting('app.lookup_key_hash', true), '')
  ));

-- Append-only history cannot be updated or deleted, even by PUBLIC.
REVOKE UPDATE, DELETE ON evidence_records FROM PUBLIC;
REVOKE UPDATE, DELETE ON outbox_event_history FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 6. Grants: application role is not an owner and has no BYPASSRLS.
--    Provision roles before running migrations (scripts/db/roles.sql).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE schema_migrations FROM PUBLIC;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    GRANT USAGE ON SCHEMA public TO autopilot_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO autopilot_app;
    REVOKE UPDATE, DELETE ON research_verification_logs, audit_logs, backlink_checks,
      evidence_records, outbox_event_history FROM autopilot_app;
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
      REVOKE ALL ON TABLE schema_migrations FROM autopilot_app;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    GRANT USAGE ON SCHEMA public TO autopilot_test;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO autopilot_test;
    IF to_regclass('public.schema_migrations') IS NOT NULL THEN
      REVOKE ALL ON TABLE schema_migrations FROM autopilot_test;
    END IF;
  END IF;
END $$;
