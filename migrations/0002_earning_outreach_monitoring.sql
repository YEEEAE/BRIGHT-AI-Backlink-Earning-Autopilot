-- Backlink earning, outreach management, backlink monitoring, audit.
-- Composite (id, tenant_id) foreign keys prevent cross-tenant references.
CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  type text NOT NULL CHECK (type IN ('directory','resource_page','guest_article','digital_pr',
    'unlinked_mention','broken_link','partnership','community')),
  domain text NOT NULL, target_page_url text NOT NULL, title text NOT NULL,
  contact_name text, contact_email text, contact_form_url text,
  relevance numeric, authority_estimate numeric, editorial_fit numeric,
  research_article_id uuid,
  suggested_anchor text, suggested_target_url text, notes text,
  score integer NOT NULL DEFAULT 0, grade text NOT NULL DEFAULT 'D',
  score_factors jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'discovered' CHECK (status IN (
    'discovered','qualified','approved','in_outreach','won','lost','rejected')),
  rejection_reason text, approved_by text, approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, type, target_page_url),
  FOREIGN KEY (research_article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  CHECK (status <> 'approved' OR approved_by IS NOT NULL)
);

CREATE TABLE outreach_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL, goal text, status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE outreach_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL, subject text NOT NULL, body text NOT NULL,
  language text NOT NULL DEFAULT 'ar',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE outreach_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  campaign_id uuid NOT NULL,
  opportunity_id uuid,
  template_id uuid,
  to_email text NOT NULL, subject text NOT NULL, body text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft','pending_approval','approved','queued','sent','failed','replied','rejected')),
  approved_by text, approved_at timestamptz, sent_at timestamptz,
  provider_ref text, failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (campaign_id, tenant_id) REFERENCES outreach_campaigns(id, tenant_id),
  FOREIGN KEY (opportunity_id, tenant_id) REFERENCES opportunities(id, tenant_id),
  FOREIGN KEY (template_id, tenant_id) REFERENCES outreach_templates(id, tenant_id),
  CHECK (status NOT IN ('approved','sent') OR approved_by IS NOT NULL)
);

CREATE TABLE backlinks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  opportunity_id uuid,
  source_url text NOT NULL, target_url text NOT NULL, source_domain text NOT NULL,
  expected_anchor text,
  status text NOT NULL DEFAULT 'unchecked'
    CHECK (status IN ('unchecked','live','lost','source_unavailable')),
  rel_type text CHECK (rel_type IS NULL OR rel_type IN ('dofollow','nofollow','sponsored','ugc')),
  anchor_text text, first_seen_at timestamptz, last_checked_at timestamptz, lost_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, source_url, target_url),
  FOREIGN KEY (opportunity_id, tenant_id) REFERENCES opportunities(id, tenant_id)
);

CREATE TABLE backlink_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  backlink_id uuid NOT NULL,
  status text NOT NULL, rel_type text, anchor_text text, http_status integer,
  changes jsonb NOT NULL DEFAULT '[]', checked_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (backlink_id, tenant_id) REFERENCES backlinks(id, tenant_id)
);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entity_type text NOT NULL, entity_id text NOT NULL, action text NOT NULL,
  actor text NOT NULL, result text NOT NULL, details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_opportunities_tenant_status ON opportunities (tenant_id, status, score DESC);
CREATE INDEX idx_messages_tenant_status ON outreach_messages (tenant_id, status);
CREATE INDEX idx_backlinks_tenant_status ON backlinks (tenant_id, status);
