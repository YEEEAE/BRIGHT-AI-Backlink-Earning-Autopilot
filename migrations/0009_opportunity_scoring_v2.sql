-- P07 durable, versioned and tenant-isolated opportunity scoring history.
ALTER TABLE opportunities
  ALTER COLUMN score DROP NOT NULL,
  ADD COLUMN latest_score_run_id uuid,
  ADD COLUMN score_model_version text,
  ADD COLUMN score_state text NOT NULL DEFAULT 'LEGACY_V1'
    CHECK(score_state IN ('LEGACY_V1','SCORABLE','INSUFFICIENT_DATA','VETOED')),
  ADD COLUMN approval_invalidated_at timestamptz,
  ADD COLUMN approval_invalidation_reason text;

CREATE TABLE opportunity_score_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  opportunity_id uuid NOT NULL, model_version text NOT NULL CHECK(model_version='opportunity-score/2.0.0'),
  score numeric CHECK(score IS NULL OR score BETWEEN 0 AND 100),
  presentation_score integer CHECK(presentation_score IS NULL OR presentation_score BETWEEN 0 AND 100),
  grade text NOT NULL CHECK(grade IN ('A','B','C','D','INSUFFICIENT_DATA')),
  coverage numeric NOT NULL CHECK(coverage BETWEEN 0 AND 1),
  scoring_state text NOT NULL CHECK(scoring_state IN ('SCORABLE','INSUFFICIENT_DATA','VETOED')),
  input_fingerprint text NOT NULL CHECK(input_fingerprint ~ '^[a-f0-9]{64}$'),
  requires_human_review boolean NOT NULL, actor text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id,tenant_id), UNIQUE(tenant_id,opportunity_id,model_version,input_fingerprint),
  FOREIGN KEY(opportunity_id,tenant_id) REFERENCES opportunities(id,tenant_id),
  CHECK((coverage < 0.60 AND grade='INSUFFICIENT_DATA') OR coverage >= 0.60)
);
CREATE INDEX opportunity_score_runs_history_idx ON opportunity_score_runs(tenant_id,opportunity_id,created_at DESC);

CREATE TABLE opportunity_score_factors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), score_run_id uuid NOT NULL,
  factor_key text NOT NULL CHECK(factor_key IN ('topical_relevance','publisher_trustworthiness','real_audience','editorial_quality','placement_context','target_page_relevance','contactability','acquisition_probability','spam_reputation_safety')),
  display_name text NOT NULL, weight integer NOT NULL CHECK(weight IN (5,10,15,20)),
  reverse_scored boolean NOT NULL DEFAULT false, raw_value jsonb,
  normalized_value numeric CHECK(normalized_value IS NULL OR normalized_value BETWEEN 0 AND 100),
  evidence_class text NOT NULL CHECK(evidence_class IN ('FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING')),
  evidence_reference text, source_url text, verification_details jsonb, provider text,
  provider_class text CHECK(provider_class IS NULL OR provider_class IN ('first_party','third_party')),
  provenance jsonb, metric_definition text,
  captured_at timestamptz, freshness_status text NOT NULL CHECK(freshness_status IN ('fresh','stale_or_incomplete','unknown')),
  explanation text NOT NULL, calculated_points numeric CHECK(calculated_points IS NULL OR calculated_points BETWEEN 0 AND 20),
  missing_reason text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,score_run_id,factor_key), FOREIGN KEY(score_run_id,tenant_id) REFERENCES opportunity_score_runs(id,tenant_id),
  CHECK(evidence_class<>'MISSING' OR (normalized_value IS NULL AND calculated_points IS NULL)),
  CHECK((factor_key='topical_relevance' AND weight=20) OR (factor_key='publisher_trustworthiness' AND weight=15)
    OR (factor_key='real_audience' AND weight=10) OR (factor_key='editorial_quality' AND weight=10)
    OR (factor_key='placement_context' AND weight=10) OR (factor_key='target_page_relevance' AND weight=10)
    OR (factor_key='contactability' AND weight=5) OR (factor_key='acquisition_probability' AND weight=10)
    OR (factor_key='spam_reputation_safety' AND weight=10)),
  CHECK(calculated_points IS NULL OR calculated_points <= weight),
  CHECK((factor_key='spam_reputation_safety' AND reverse_scored=true)
    OR (factor_key<>'spam_reputation_safety' AND reverse_scored=false))
);
CREATE INDEX opportunity_score_factors_lookup_idx ON opportunity_score_factors(tenant_id,score_run_id,factor_key);

CREATE TABLE opportunity_score_vetoes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), score_run_id uuid NOT NULL,
  veto_code text NOT NULL CHECK(veto_code IN ('PAID_LINK_MANIPULATION','MANDATORY_RECIPROCAL_EXCHANGE','PBN_OR_LINK_FARM','PROHIBITED_PUBLISHER','DECEPTIVE_OR_UNLAWFUL_PLACEMENT','NO_LEGITIMATE_EDITORIAL_PATH','UNSUITABLE_AUDIENCE_OR_CONTEXT')),
  explanation text NOT NULL, evidence_reference text, operator_decision boolean NOT NULL,
  actor text NOT NULL, occurred_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(score_run_id,tenant_id) REFERENCES opportunity_score_runs(id,tenant_id)
);
CREATE INDEX opportunity_score_vetoes_lookup_idx ON opportunity_score_vetoes(tenant_id,score_run_id);
ALTER TABLE opportunities ADD CONSTRAINT opportunities_latest_score_fk
  FOREIGN KEY(latest_score_run_id,tenant_id) REFERENCES opportunity_score_runs(id,tenant_id);

ALTER TABLE discovery_candidates
  ADD COLUMN promoted_opportunity_id uuid, ADD COLUMN promoted_by text, ADD COLUMN promoted_at timestamptz,
  ADD CONSTRAINT discovery_candidates_promotion_fk FOREIGN KEY(promoted_opportunity_id,tenant_id) REFERENCES opportunities(id,tenant_id),
  ADD CONSTRAINT discovery_candidates_promotion_metadata_ck CHECK(
    (promoted_opportunity_id IS NULL AND promoted_by IS NULL AND promoted_at IS NULL)
    OR (promoted_opportunity_id IS NOT NULL AND promoted_by IS NOT NULL AND promoted_at IS NOT NULL));

ALTER TABLE phase06_evidence DROP CONSTRAINT phase06_evidence_related_type_check;
ALTER TABLE phase06_evidence ADD CONSTRAINT phase06_evidence_related_type_check
  CHECK(related_type IN ('discovery_candidate','aeo_observation','opportunity'));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['opportunity_score_runs','opportunity_score_factors','opportunity_score_vetoes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'',true),'''')::uuid)',t);
  END LOOP;
END $$;
REVOKE UPDATE,DELETE ON opportunity_score_runs,opportunity_score_factors,opportunity_score_vetoes FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autopilot_app') THEN
    GRANT SELECT,INSERT ON opportunity_score_runs,opportunity_score_factors,opportunity_score_vetoes TO autopilot_app;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='autopilot_test') THEN
    GRANT SELECT ON opportunity_score_runs,opportunity_score_factors,opportunity_score_vetoes TO autopilot_test;
  END IF;
END $$;
