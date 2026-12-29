-- BRIGHT-AI-Backlink-Earning-Autopilot — standalone schema (PostgreSQL).
-- Multi-tenant: every tenant-owned table carries tenant_id.
-- Child references use composite (id, tenant_id) foreign keys so a row can
-- never point at another tenant's parent row, even at the database layer.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE research_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  title text NOT NULL, slug text NOT NULL, description text NOT NULL DEFAULT '',
  language text NOT NULL DEFAULT 'ar', geography text, industry text,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE research_source_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  domain text NOT NULL, publisher text NOT NULL, source_type text NOT NULL,
  feed_url text, enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, domain)
);

CREATE TABLE research_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  registry_id uuid,
  publisher text NOT NULL, title text NOT NULL,
  source_url text NOT NULL, canonical_url text NOT NULL, domain text NOT NULL,
  publication_date date, last_checked_at timestamptz, source_type text NOT NULL,
  reliability_level text NOT NULL DEFAULT 'unassessed', reliability_factors jsonb NOT NULL DEFAULT '[]',
  extraction_status text NOT NULL DEFAULT 'pending',
  verification_status text NOT NULL DEFAULT 'pending',
  content_fingerprint text, metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, canonical_url),
  UNIQUE (tenant_id, content_fingerprint),
  FOREIGN KEY (registry_id, tenant_id) REFERENCES research_source_registry(id, tenant_id)
);

CREATE TABLE research_statistics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  topic_id uuid NOT NULL,
  source_id uuid NOT NULL,
  metric_name text NOT NULL, metric_value numeric NOT NULL, metric_unit text NOT NULL,
  metric_definition text NOT NULL DEFAULT '', population text, geography text,
  sample_size integer CHECK (sample_size IS NULL OR sample_size > 0),
  methodology text, observation_start date, observation_end date, publication_date date,
  source_excerpt text NOT NULL, source_url text NOT NULL,
  confidence_level text NOT NULL DEFAULT 'unassessed',
  verification_status text NOT NULL DEFAULT 'DISCOVERED' CHECK (verification_status IN (
    'DISCOVERED','EXTRACTED','PENDING_VERIFICATION','VERIFIED','NEEDS_HUMAN_REVIEW',
    'REJECTED','STALE','SOURCE_UNAVAILABLE','APPROVED_FOR_PUBLICATION')),
  origin text NOT NULL DEFAULT 'external',
  approved_by text, approved_at timestamptz, rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (topic_id, tenant_id) REFERENCES research_topics(id, tenant_id),
  FOREIGN KEY (source_id, tenant_id) REFERENCES research_sources(id, tenant_id),
  CHECK (verification_status <> 'APPROVED_FOR_PUBLICATION' OR approved_by IS NOT NULL),
  CHECK (verification_status <> 'REJECTED' OR rejection_reason IS NOT NULL)
);

CREATE TABLE research_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  statistic_id uuid NOT NULL,
  source_id uuid NOT NULL,
  evidence_type text NOT NULL, evidence_reference text,
  extracted_value text, verified_value text, verification_result text NOT NULL,
  verifier_version text, reviewer_notes text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (statistic_id, tenant_id) REFERENCES research_statistics(id, tenant_id),
  FOREIGN KEY (source_id, tenant_id) REFERENCES research_sources(id, tenant_id)
);

CREATE TABLE research_statistic_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  statistic_id uuid NOT NULL,
  revision integer NOT NULL, snapshot jsonb NOT NULL,
  change_reason text, changed_by text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (statistic_id, revision),
  FOREIGN KEY (statistic_id, tenant_id) REFERENCES research_statistics(id, tenant_id)
);

CREATE TABLE research_articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  topic_id uuid NOT NULL,
  title text NOT NULL, slug text NOT NULL, description text NOT NULL DEFAULT '',
  content_html text NOT NULL DEFAULT '', language text NOT NULL DEFAULT 'ar',
  article_version integer NOT NULL DEFAULT 1,
  publication_status text NOT NULL DEFAULT 'draft'
    CHECK (publication_status IN ('draft','in_review','published')),
  canonical_url text NOT NULL, seo jsonb NOT NULL DEFAULT '{}',
  published_at timestamptz, last_reviewed_at timestamptz, next_review_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, canonical_url),
  UNIQUE (tenant_id, slug, language),
  FOREIGN KEY (topic_id, tenant_id) REFERENCES research_topics(id, tenant_id)
);

CREATE TABLE research_article_statistics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  article_id uuid NOT NULL,
  statistic_id uuid NOT NULL,
  citation_no integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (article_id, statistic_id), UNIQUE (article_id, citation_no),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  FOREIGN KEY (statistic_id, tenant_id) REFERENCES research_statistics(id, tenant_id)
);

CREATE TABLE research_article_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  article_id uuid NOT NULL,
  version integer NOT NULL, snapshot jsonb NOT NULL, change_reason text, changed_by text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (article_id, version),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id)
);

CREATE TABLE research_verification_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entity_type text NOT NULL, entity_id text NOT NULL, action text NOT NULL,
  actor text NOT NULL, result text NOT NULL, details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE research_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_type text NOT NULL, payload jsonb NOT NULL DEFAULT '{}', max_attempts integer NOT NULL DEFAULT 5,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','dead')),
  attempts integer NOT NULL DEFAULT 0, locked_by text, lease_expires_at timestamptz,
  run_after timestamptz, last_error text, idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX idx_statistics_tenant_status ON research_statistics (tenant_id, verification_status);
CREATE INDEX idx_articles_tenant_status ON research_articles (tenant_id, publication_status);
CREATE INDEX idx_jobs_tenant_status ON research_jobs (tenant_id, status, run_after);
