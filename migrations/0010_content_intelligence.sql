-- P08: Content Intelligence & Editorial Governance.
-- Forward-only migration applied after 0001-0009. Adds tenant-scoped content
-- briefs, durable claim maps, editorial validation runs, version-bound
-- append-only approvals and approval invalidation history. Legacy articles are
-- untouched: brief_id stays NULL and their historical status is not relabeled.

-- ---------------------------------------------------------------------------
-- 1. Content briefs
-- ---------------------------------------------------------------------------
CREATE TABLE research_content_briefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  topic_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) > 0 AND length(title) <= 300),
  primary_subject text NOT NULL CHECK (length(btrim(primary_subject)) > 0 AND length(primary_subject) <= 500),
  search_intent text NOT NULL CHECK (search_intent IN (
    'informational','commercial_investigation','comparison','navigational','research')),
  intended_audience text NOT NULL CHECK (length(btrim(intended_audience)) > 0 AND length(intended_audience) <= 500),
  user_problem text NOT NULL CHECK (length(btrim(user_problem)) > 0 AND length(user_problem) <= 2000),
  content_format text NOT NULL CHECK (content_format IN (
    'original_research','industry_benchmark','data_report','evidence_backed_guide',
    'technical_explainer','product_capability_explainer','comparison_methodology_report',
    'reference_resource')),
  language text NOT NULL DEFAULT 'ar' CHECK (language ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  geographic_scope text,
  target_products jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(target_products) = 'array'),
  proposed_canonical text NOT NULL CHECK (
    proposed_canonical ~ '^https://' AND proposed_canonical !~ '^https://[^/@]+@'),
  meta_description text,
  primary_keyword text,
  secondary_keywords jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(secondary_keywords) = 'array'),
  proposed_outline jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(proposed_outline) = 'array'),
  required_evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_evidence) = 'array'),
  required_claims jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_claims) = 'array'),
  internal_link_candidates jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(internal_link_candidates) = 'array'),
  editorial_requirements jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(editorial_requirements) = 'array'),
  content_risks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(content_risks) = 'array'),
  exclusions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(exclusions) = 'array'),
  metric_evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metric_evidence) = 'object'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','in_review','approved','rejected','archived')),
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  reviewed_by text,
  reviewed_at timestamptz,
  review_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (topic_id, tenant_id) REFERENCES research_topics(id, tenant_id),
  CHECK (status <> 'approved' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX research_content_briefs_tenant_status_idx
  ON research_content_briefs (tenant_id, status, created_at DESC);
CREATE INDEX research_content_briefs_tenant_topic_idx
  ON research_content_briefs (tenant_id, topic_id);

-- Articles may be linked to the brief they were generated from. Legacy rows
-- keep brief_id NULL and are never retroactively approved.
ALTER TABLE research_articles
  ADD COLUMN brief_id uuid,
  ADD CONSTRAINT research_articles_brief_fk
    FOREIGN KEY (brief_id, tenant_id) REFERENCES research_content_briefs(id, tenant_id);

-- ---------------------------------------------------------------------------
-- 2. Durable claim map (one row per claim per article version)
-- ---------------------------------------------------------------------------
CREATE TABLE research_article_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  article_id uuid NOT NULL,
  article_version integer NOT NULL CHECK (article_version > 0),
  claim_key text NOT NULL CHECK (length(btrim(claim_key)) > 0 AND length(claim_key) <= 200),
  claim_text text NOT NULL CHECK (length(btrim(claim_text)) > 0 AND length(claim_text) <= 4000),
  claim_type text NOT NULL CHECK (claim_type IN ('quantitative','qualitative')),
  section_ref text,
  citation_no integer CHECK (citation_no IS NULL OR citation_no > 0),
  statistic_id uuid,
  evidence_id text,
  evidence_excerpt text CHECK (evidence_excerpt IS NULL OR length(evidence_excerpt) <= 4000),
  source_url text CHECK (
    source_url IS NULL OR (source_url ~ '^https://' AND source_url !~ '^https://[^/@]+@')),
  evidence_class text NOT NULL CHECK (evidence_class IN (
    'FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING')),
  verification_status text NOT NULL DEFAULT 'DRAFT' CHECK (verification_status IN (
    'DRAFT','EVIDENCE_REQUIRED','SUPPORTED','NEEDS_REVIEW','APPROVED','REJECTED','STALE')),
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provenance) = 'object'),
  explanation text,
  mandatory boolean NOT NULL DEFAULT true,
  reviewer text,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, article_id, article_version, claim_key),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  FOREIGN KEY (statistic_id, tenant_id) REFERENCES research_statistics(id, tenant_id),
  CHECK (claim_type <> 'quantitative' OR statistic_id IS NOT NULL),
  CHECK (claim_type <> 'quantitative' OR evidence_class IN ('FACT_VERIFIED','PROVIDER_METRIC')),
  CHECK (evidence_class <> 'MISSING' OR verification_status <> 'APPROVED'),
  CHECK (evidence_class <> 'MODEL_INFERENCE' OR verification_status <> 'APPROVED'),
  CHECK (verification_status <> 'APPROVED'
    OR (reviewer IS NOT NULL AND reviewed_at IS NOT NULL
      AND evidence_class IN ('FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE'))),
  CHECK (evidence_class <> 'PROVIDER_METRIC' OR (
    provenance ? 'provider' AND provenance ? 'metric_definition'
    AND provenance ? 'extracted_at'
    AND (provenance ? 'source_property' OR provenance ? 'property'))),
  CHECK (evidence_class <> 'OPERATOR_ESTIMATE' OR verification_status <> 'APPROVED'
    OR (explanation IS NOT NULL AND length(btrim(explanation)) > 0)
    OR (review_note IS NOT NULL AND length(btrim(review_note)) > 0))
);
CREATE INDEX research_article_claims_article_idx
  ON research_article_claims (tenant_id, article_id, article_version, claim_key);
CREATE INDEX research_article_claims_statistic_idx
  ON research_article_claims (tenant_id, statistic_id);

-- ---------------------------------------------------------------------------
-- 3. Append-only editorial validation runs
-- ---------------------------------------------------------------------------
CREATE TABLE research_editorial_validation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  article_id uuid NOT NULL,
  article_version integer NOT NULL CHECK (article_version > 0),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  seo_sha256 text NOT NULL CHECK (seo_sha256 ~ '^[a-f0-9]{64}$'),
  claim_map_hash text NOT NULL CHECK (claim_map_hash ~ '^[a-f0-9]{64}$'),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  validation_version text NOT NULL CHECK (length(btrim(validation_version)) > 0),
  decision text NOT NULL CHECK (decision IN ('pass','fail')),
  critical_failures integer NOT NULL DEFAULT 0 CHECK (critical_failures >= 0),
  warnings integer NOT NULL DEFAULT 0 CHECK (warnings >= 0),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  report_hash text NOT NULL CHECK (report_hash ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id)
);
CREATE INDEX research_editorial_validation_runs_article_idx
  ON research_editorial_validation_runs (tenant_id, article_id, created_at DESC);
CREATE INDEX research_editorial_validation_runs_snapshot_idx
  ON research_editorial_validation_runs (tenant_id, article_id, snapshot_sha256, decision);

-- ---------------------------------------------------------------------------
-- 4. Append-only, version-bound editorial approvals and invalidations
-- ---------------------------------------------------------------------------
CREATE TABLE research_article_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  article_id uuid NOT NULL,
  article_version integer NOT NULL CHECK (article_version > 0),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  seo_sha256 text NOT NULL CHECK (seo_sha256 ~ '^[a-f0-9]{64}$'),
  claim_map_hash text NOT NULL CHECK (claim_map_hash ~ '^[a-f0-9]{64}$'),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  claim_count integer NOT NULL CHECK (claim_count >= 0),
  validation_run_id uuid,
  validation_report_hash text NOT NULL CHECK (validation_report_hash ~ '^[a-f0-9]{64}$'),
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  reviewer text NOT NULL CHECK (length(btrim(reviewer)) > 0),
  reviewer_role text NOT NULL DEFAULT 'reviewer' CHECK (reviewer_role = 'reviewer'),
  notes text,
  decided_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, article_id, article_version, snapshot_sha256, decision),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  FOREIGN KEY (validation_run_id, tenant_id)
    REFERENCES research_editorial_validation_runs(id, tenant_id),
  CHECK (decision <> 'APPROVED' OR validation_run_id IS NOT NULL)
);
CREATE INDEX research_article_approvals_article_idx
  ON research_article_approvals (tenant_id, article_id, created_at DESC);

CREATE TABLE research_article_approval_invalidations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  approval_id uuid NOT NULL,
  article_id uuid NOT NULL,
  article_version integer NOT NULL CHECK (article_version > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  invalidated_by text NOT NULL CHECK (length(btrim(invalidated_by)) > 0),
  invalidated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, approval_id),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (approval_id, tenant_id) REFERENCES research_article_approvals(id, tenant_id),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id)
);
CREATE INDEX research_article_approval_invalidations_article_idx
  ON research_article_approval_invalidations (tenant_id, article_id, invalidated_at DESC);

-- ---------------------------------------------------------------------------
-- 5. Row Level Security, FORCE RLS and append-only privileges
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'research_content_briefs','research_article_claims',
    'research_editorial_validation_runs','research_article_approvals',
    'research_article_approval_invalidations']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

REVOKE UPDATE, DELETE ON research_editorial_validation_runs FROM PUBLIC;
REVOKE UPDATE, DELETE ON research_article_approvals FROM PUBLIC;
REVOKE UPDATE, DELETE ON research_article_approval_invalidations FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON research_content_briefs, research_article_claims TO autopilot_app;
    GRANT SELECT, INSERT ON research_editorial_validation_runs, research_article_approvals,
      research_article_approval_invalidations TO autopilot_app;
    REVOKE UPDATE, DELETE ON research_editorial_validation_runs, research_article_approvals,
      research_article_approval_invalidations FROM autopilot_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    GRANT SELECT ON research_content_briefs, research_article_claims,
      research_editorial_validation_runs, research_article_approvals,
      research_article_approval_invalidations TO autopilot_test;
  END IF;
END $$;
