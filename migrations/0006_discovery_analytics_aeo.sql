-- P06: trusted sources, analytics imports, discovery registry/candidates, and
-- manually captured AEO/GEO observations. External discovery is disabled by
-- default. Existing source domains become pending and cannot be fetched.

ALTER TABLE research_source_registry
  ALTER COLUMN enabled SET DEFAULT false,
  ADD COLUMN publisher_name text,
  ADD COLUMN owner text,
  ADD COLUMN owner_contact text,
  ADD COLUMN country text,
  ADD COLUMN language text NOT NULL DEFAULT 'und',
  ADD COLUMN reliability_status text NOT NULL DEFAULT 'unassessed',
  ADD COLUMN approval_status text NOT NULL DEFAULT 'pending_review',
  ADD COLUMN allowed_discovery_methods jsonb NOT NULL DEFAULT '["manual"]'::jsonb,
  ADD COLUMN last_verified_at timestamptz,
  ADD COLUMN approved_by text,
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN disabled_reason text,
  ADD COLUMN source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
UPDATE research_source_registry SET enabled = false, approval_status = 'pending_review';
UPDATE research_source_registry SET publisher_name = publisher WHERE publisher_name IS NULL;
ALTER TABLE research_source_registry
  ALTER COLUMN publisher_name SET NOT NULL,
  ADD CONSTRAINT research_source_registry_approval_ck CHECK (approval_status IN ('pending_review','approved','rejected','disabled')),
  ADD CONSTRAINT research_source_registry_methods_ck CHECK (jsonb_typeof(allowed_discovery_methods) = 'array'),
  ADD CONSTRAINT research_source_registry_metadata_ck CHECK (jsonb_typeof(source_metadata) = 'object'),
  ADD CONSTRAINT research_source_registry_approved_ck CHECK (approval_status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND enabled));

ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_related_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_related_type_check
  CHECK (related_type IN ('statistic','opportunity','backlink','backlink_check','discovery_candidate','aeo_observation'));

CREATE TABLE analytics_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('gsc','ga4','bing')), property_id text NOT NULL,
  date_from date NOT NULL, date_to date NOT NULL, extracted_at timestamptz NOT NULL,
  file_hash text NOT NULL CHECK (file_hash ~ '^[a-f0-9]{64}$'), uploaded_by text NOT NULL,
  row_count integer NOT NULL CHECK (row_count >= 0), accepted_rows integer NOT NULL CHECK (accepted_rows >= 0),
  rejected_rows integer NOT NULL CHECK (rejected_rows >= 0), status text NOT NULL CHECK (status IN ('processing','completed','partial','failed')),
  normalized_rows jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), CHECK(date_from <= date_to), CHECK(accepted_rows + rejected_rows <= row_count), CHECK(jsonb_typeof(normalized_rows)='array')
);
CREATE TABLE analytics_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('gsc','ga4','bing')), property_id text NOT NULL,
  metric_name text NOT NULL, metric_value numeric NOT NULL, metric_unit text NOT NULL,
  dimensions jsonb NOT NULL DEFAULT '{}'::jsonb, reporting_date date NOT NULL,
  import_batch_id uuid NOT NULL, evidence_reference text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(import_batch_id,tenant_id) REFERENCES analytics_import_batches(id,tenant_id),
  UNIQUE(import_batch_id,metric_name,reporting_date,dimensions),
  CHECK(jsonb_typeof(dimensions)='object'), CHECK(metric_value >= 0)
);
CREATE INDEX analytics_metrics_tenant_provider_date_idx ON analytics_metrics(tenant_id,provider,reporting_date DESC);

CREATE TABLE discovery_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider_id text NOT NULL, provider_name text NOT NULL, capabilities jsonb NOT NULL,
  configuration_schema jsonb NOT NULL DEFAULT '{}'::jsonb, authentication_mode text NOT NULL DEFAULT 'none',
  rate_limit jsonb, timeout_ms integer NOT NULL DEFAULT 1000 CHECK(timeout_ms >= 0),
  health_check_spec jsonb NOT NULL DEFAULT '{}'::jsonb, result_normalizer text NOT NULL DEFAULT 'phase06-v1',
  error_classifier text NOT NULL DEFAULT 'default',
  status text NOT NULL DEFAULT 'disabled' CHECK(status IN ('enabled','disabled')),
  health_status text NOT NULL DEFAULT 'unknown' CHECK(health_status IN ('unknown','healthy','degraded','unavailable')),
  discovery_methods jsonb NOT NULL DEFAULT '["manual"]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,provider_id),
  CHECK(jsonb_typeof(capabilities)='array'), CHECK(jsonb_typeof(configuration_schema)='object'), CHECK(jsonb_typeof(discovery_methods)='array'), CHECK(jsonb_typeof(health_check_spec)='object')
);

CREATE TABLE discovery_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  candidate_type text NOT NULL CHECK(candidate_type IN ('brand_mention','unlinked_mention','broken_link','resource_page','editorial_publication','research_reference')),
  brand_or_product text NOT NULL, source_url text NOT NULL, target_url text, canonical_source_url text NOT NULL,
  publisher text, title text, discovery_provider text NOT NULL, discovery_method text NOT NULL,
  discovered_at timestamptz NOT NULL, evidence_reference text,
  raw_observation_hash text NOT NULL CHECK(raw_observation_hash ~ '^[a-f0-9]{64}$'),
  confidence_class text NOT NULL CHECK(confidence_class IN ('FACT_VERIFIED','OBSERVED','REPORTED','ESTIMATE','HYPOTHESIS','UNKNOWN')),
  status text NOT NULL DEFAULT 'discovered' CHECK(status IN ('discovered','enriched','qualified','review','approved','rejected','duplicate','disqualified')),
  reviewer text, reviewed_at timestamptz, rejection_reason text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key text NOT NULL CHECK(dedupe_key ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,dedupe_key),
  CHECK(jsonb_typeof(metadata)='object'), CHECK(status <> 'approved' OR reviewer IS NOT NULL)
);
CREATE INDEX discovery_candidates_tenant_status_idx ON discovery_candidates(tenant_id,status,discovered_at DESC);
CREATE INDEX discovery_candidates_tenant_type_idx ON discovery_candidates(tenant_id,candidate_type,discovered_at DESC);

CREATE TABLE aeo_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  engine text NOT NULL, query text NOT NULL, country text NOT NULL, language text NOT NULL, locale text,
  captured_at timestamptz NOT NULL, access_mode text NOT NULL,
  result_status text NOT NULL CHECK(result_status IN ('mentioned','cited','cited_product_page','not_mentioned','unavailable','not_measured')),
  brand_mentioned boolean NOT NULL DEFAULT false, product_mentioned text, citation_present boolean NOT NULL DEFAULT false,
  cited_url text, cited_domain text, answer_excerpt text, evidence_record_id text,
  measurement_method text NOT NULL, measurement_version text NOT NULL, actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,tenant_id),
  CHECK((result_status NOT IN ('cited','cited_product_page')) OR (citation_present AND cited_url IS NOT NULL AND cited_domain IS NOT NULL)),
  CHECK(NOT citation_present OR cited_url IS NOT NULL)
);
CREATE INDEX aeo_observations_tenant_engine_date_idx ON aeo_observations(tenant_id,engine,captured_at DESC);

-- P06 evidence remains append-only and uses evidence/1.0.0, with an explicit
-- polymorphic link so candidate/AEO evidence is not misrepresented as an
-- opportunity or a statistic in the legacy evidence table.
CREATE TABLE phase06_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  evidence_id text NOT NULL, source_url text NOT NULL, canonical_url text NOT NULL, captured_at timestamptz NOT NULL,
  content_fingerprint text NOT NULL CHECK(content_fingerprint ~ '^[a-f0-9]{64}$'),
  evidence_type text NOT NULL, exact_excerpt text, evidence_class text NOT NULL,
  extracted_value jsonb, verified_value jsonb, verification_method text NOT NULL,
  verification_version text NOT NULL, verification_result text NOT NULL,
  actor text NOT NULL, related_type text NOT NULL CHECK(related_type IN ('discovery_candidate','aeo_observation')),
  related_id text NOT NULL, evidence_integrity jsonb NOT NULL, contract_version text NOT NULL DEFAULT 'evidence/1.0.0',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,evidence_id),
  CHECK(evidence_class IN ('FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING')),
  CHECK(verification_result IN ('pass','partial','fail','not_verified')),
  CHECK(evidence_class <> 'MODEL_INFERENCE' OR verification_result <> 'pass'),
  CHECK(evidence_class <> 'MISSING' OR (extracted_value IS NULL AND verified_value IS NULL AND verification_result='not_verified')),
  CHECK(jsonb_typeof(evidence_integrity)='object' AND evidence_integrity->>'algorithm'='sha256' AND evidence_integrity->>'digest' ~ '^[a-f0-9]{64}$')
);
CREATE INDEX phase06_evidence_related_idx ON phase06_evidence(tenant_id,related_type,related_id,created_at);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['analytics_import_batches','analytics_metrics','discovery_providers','discovery_candidates','aeo_observations','phase06_evidence'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'',true),'''')::uuid)',t);
  END LOOP;
END $$;
REVOKE UPDATE,DELETE ON phase06_evidence FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autopilot_app') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON analytics_import_batches,analytics_metrics,discovery_providers,discovery_candidates,aeo_observations,phase06_evidence TO autopilot_app;
    REVOKE UPDATE,DELETE ON phase06_evidence FROM autopilot_app;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autopilot_test') THEN
    GRANT SELECT ON analytics_import_batches,analytics_metrics,discovery_providers,discovery_candidates,aeo_observations,phase06_evidence TO autopilot_test;
  END IF;
END $$;
