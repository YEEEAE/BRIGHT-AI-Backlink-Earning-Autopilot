-- P09: Editorial Outreach, Relationship Management & Safe Delivery.
-- Forward-only migration applied after 0001-0010. It hardens the legacy
-- outreach tables (removes plaintext recipient addresses, adds governed
-- versions/approvals) and adds encrypted contact registry, suppression list,
-- immutable templates/approval snapshots, delivery events and relationship
-- history. No real provider is enabled by this migration.

-- ---------------------------------------------------------------------------
-- 0. P08 preflight: enforce evidence_id referential integrity at the database
-- ---------------------------------------------------------------------------
ALTER TABLE research_article_claims
  ADD CONSTRAINT research_article_claims_evidence_fk
  FOREIGN KEY (tenant_id, evidence_id)
  REFERENCES evidence_records (tenant_id, evidence_id);

-- ---------------------------------------------------------------------------
-- 1. Contacts: application-layer encrypted email + HMAC lookup hash only
-- ---------------------------------------------------------------------------
CREATE TABLE outreach_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email_ciphertext text NOT NULL CHECK (
    email_ciphertext ~ '^v1\.[a-f0-9]{12}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  email_hash text NOT NULL CHECK (email_hash ~ '^[a-f0-9]{64}$'),
  email_domain text NOT NULL CHECK (email_domain ~ '^[a-z0-9.-]+$'),
  display_name text,
  role_title text,
  organization text,
  source_type text NOT NULL CHECK (source_type IN (
    'publisher_website','public_page','official_directory','editorial_contact_form',
    'inbound_reply','opportunity_record','manual_operator','imported_list')),
  source_url text,
  provenance jsonb NOT NULL CHECK (
    jsonb_typeof(provenance) = 'object' AND provenance <> '{}'::jsonb),
  verification_status text NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified','operator_confirmed','bounced','invalid')),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','unsubscribed','bounced','invalid','archived')),
  notes text,
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, email_hash)
);
CREATE INDEX outreach_contacts_tenant_domain_idx
  ON outreach_contacts (tenant_id, email_domain, created_at DESC);
CREATE INDEX outreach_contacts_tenant_status_idx
  ON outreach_contacts (tenant_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Suppression / do-not-contact registry (append-only)
-- outreach_messages needs its composite (id, tenant_id) key before dependent
-- composite foreign keys are declared below.
-- ---------------------------------------------------------------------------
ALTER TABLE outreach_messages
  ADD CONSTRAINT outreach_messages_id_tenant_key UNIQUE (id, tenant_id);

CREATE TABLE outreach_suppressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  suppression_key text NOT NULL CHECK (length(btrim(suppression_key)) > 0),
  scope text NOT NULL CHECK (scope IN ('email','domain')),
  email_hash text,
  email_domain text,
  reason text NOT NULL CHECK (reason IN (
    'unsubscribe','hard_bounce','complaint','manual','legal','role_address','invalid_recipient')),
  source text NOT NULL CHECK (length(btrim(source)) > 0),
  campaign_id uuid,
  message_id uuid,
  occurred_at timestamptz NOT NULL,
  recorded_by text NOT NULL CHECK (length(btrim(recorded_by)) > 0),
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, suppression_key),
  FOREIGN KEY (campaign_id, tenant_id) REFERENCES outreach_campaigns(id, tenant_id),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id),
  CHECK (
    (scope = 'email' AND email_hash IS NOT NULL AND email_hash ~ '^[a-f0-9]{64}$'
      AND suppression_key = 'email:' || email_hash
      AND (email_domain IS NULL OR email_domain ~ '^[a-z0-9.-]+$'))
    OR
    (scope = 'domain' AND email_hash IS NULL AND email_domain IS NOT NULL
      AND email_domain = lower(email_domain) AND email_domain ~ '^[a-z0-9.-]+$'
      AND suppression_key = 'domain:' || email_domain)
  )
);
CREATE INDEX outreach_suppressions_tenant_scope_idx
  ON outreach_suppressions (tenant_id, scope, created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Template versioning (append-only versions; template row is a pointer)
-- ---------------------------------------------------------------------------
ALTER TABLE outreach_templates
  ADD COLUMN description text,
  ADD COLUMN category text,
  ADD COLUMN status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('draft','pending_approval','active','approved','archived')),
  ADD COLUMN current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
  ADD COLUMN required_variables jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(required_variables) = 'array'),
  ADD COLUMN disclosures jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(disclosures) = 'array'),
  ADD COLUMN created_by text NOT NULL DEFAULT 'legacy',
  ADD COLUMN updated_by text,
  ADD COLUMN approved_by text,
  ADD COLUMN approved_at timestamptz,
  ADD CONSTRAINT outreach_templates_approved_ck CHECK (
    status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL));

CREATE TABLE outreach_template_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  template_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  subject text NOT NULL CHECK (length(btrim(subject)) > 0 AND length(subject) <= 500),
  body text NOT NULL CHECK (length(btrim(body)) > 0 AND length(body) <= 100000),
  language text NOT NULL DEFAULT 'ar' CHECK (language ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  variables jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(variables) = 'array'),
  disclosures jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(disclosures) = 'array'),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, template_id, version),
  FOREIGN KEY (template_id, tenant_id) REFERENCES outreach_templates(id, tenant_id)
);
CREATE INDEX outreach_template_versions_template_idx
  ON outreach_template_versions (tenant_id, template_id, version DESC);

-- ---------------------------------------------------------------------------
-- 4. Campaign governance extensions
-- ---------------------------------------------------------------------------
ALTER TABLE outreach_campaigns
  ADD COLUMN description text,
  ADD COLUMN daily_limit integer CHECK (daily_limit IS NULL OR daily_limit >= 0),
  ADD COLUMN domain_cooldown_hours integer
    CHECK (domain_cooldown_hours IS NULL OR domain_cooldown_hours >= 0),
  ADD COLUMN follow_up_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN sender_identity jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(sender_identity) = 'object'),
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  ADD COLUMN created_by text,
  ADD COLUMN updated_by text,
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN archived_at timestamptz,
  ADD CONSTRAINT outreach_campaigns_status_check
    CHECK (status IN ('active','paused','archived','completed'));

-- ---------------------------------------------------------------------------
-- 5. Governed messages: remove plaintext to_email, bind recipient/version/approval
-- ---------------------------------------------------------------------------
ALTER TABLE outreach_messages
  DROP CONSTRAINT IF EXISTS outreach_messages_status_check,
  DROP COLUMN IF EXISTS to_email,
  ADD COLUMN contact_id uuid,
  ADD COLUMN recipient_hash text,
  ADD COLUMN recipient_domain text,
  ADD COLUMN template_version_id uuid,
  ADD COLUMN template_version integer,
  ADD COLUMN template_checksum text,
  ADD COLUMN message_version integer NOT NULL DEFAULT 1 CHECK (message_version > 0),
  ADD COLUMN subject_hash text,
  ADD COLUMN body_hash text,
  ADD COLUMN content_hash text,
  ADD COLUMN approval_id uuid,
  ADD COLUMN scoring_run_id uuid,
  ADD COLUMN scoring_fingerprint text,
  ADD COLUMN article_id uuid,
  ADD COLUMN article_version integer,
  ADD COLUMN article_snapshot_hash text,
  ADD COLUMN idempotency_key text,
  ADD COLUMN outbox_event_id uuid,
  ADD COLUMN queued_at timestamptz,
  ADD COLUMN sending_started_at timestamptz,
  ADD COLUMN delivery_status text,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN replied_at timestamptz,
  ADD COLUMN bounced_at timestamptz,
  ADD COLUMN unsubscribed_at timestamptz,
  ADD COLUMN failure_code text,
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN last_attempt_at timestamptz,
  ADD COLUMN created_by text,
  ADD COLUMN updated_by text,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object');

ALTER TABLE outreach_messages
  ADD CONSTRAINT outreach_messages_status_check CHECK (status IN (
    'draft','pending_approval','approved','queued','sending','sent','delivered',
    'failed','replied','rejected','delivery_unknown','bounced','complained',
    'unsubscribed','suppressed','cancelled','approval_invalidated')),
  ADD CONSTRAINT outreach_messages_recipient_hash_ck
    CHECK (recipient_hash IS NULL OR recipient_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_subject_hash_ck
    CHECK (subject_hash IS NULL OR subject_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_body_hash_ck
    CHECK (body_hash IS NULL OR body_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_content_hash_ck
    CHECK (content_hash IS NULL OR content_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_scoring_fp_ck
    CHECK (scoring_fingerprint IS NULL OR scoring_fingerprint ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_article_snapshot_ck
    CHECK (article_snapshot_hash IS NULL OR article_snapshot_hash ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT outreach_messages_contact_fk
    FOREIGN KEY (contact_id, tenant_id) REFERENCES outreach_contacts(id, tenant_id),
  ADD CONSTRAINT outreach_messages_template_version_fk
    FOREIGN KEY (template_version_id, tenant_id) REFERENCES outreach_template_versions(id, tenant_id),
  ADD CONSTRAINT outreach_messages_scoring_run_fk
    FOREIGN KEY (scoring_run_id, tenant_id) REFERENCES opportunity_score_runs(id, tenant_id),
  ADD CONSTRAINT outreach_messages_article_fk
    FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  ADD CONSTRAINT outreach_messages_outbox_fk
    FOREIGN KEY (outbox_event_id, tenant_id) REFERENCES outbox_events(id, tenant_id);

CREATE INDEX outreach_messages_tenant_status_idx
  ON outreach_messages (tenant_id, status, created_at DESC);
CREATE INDEX outreach_messages_tenant_contact_idx
  ON outreach_messages (tenant_id, contact_id, created_at DESC);
CREATE INDEX outreach_messages_tenant_domain_idx
  ON outreach_messages (tenant_id, recipient_domain, sent_at DESC);

-- ---------------------------------------------------------------------------
-- 6. Append-only message revisions and immutable approval snapshots
-- ---------------------------------------------------------------------------
CREATE TABLE outreach_message_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  message_id uuid NOT NULL,
  message_version integer NOT NULL CHECK (message_version > 0),
  recipient_hash text NOT NULL CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
  subject_hash text NOT NULL CHECK (subject_hash ~ '^[a-f0-9]{64}$'),
  body_hash text NOT NULL CHECK (body_hash ~ '^[a-f0-9]{64}$'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  template_version_id uuid,
  change_reason text,
  created_by text NOT NULL CHECK (length(btrim(created_by)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, message_id, message_version),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id),
  FOREIGN KEY (template_version_id, tenant_id) REFERENCES outreach_template_versions(id, tenant_id)
);
CREATE INDEX outreach_message_revisions_message_idx
  ON outreach_message_revisions (tenant_id, message_id, message_version DESC);

CREATE TABLE outreach_message_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  message_id uuid NOT NULL,
  message_version integer NOT NULL CHECK (message_version > 0),
  contact_id uuid NOT NULL,
  recipient_hash text NOT NULL CHECK (recipient_hash ~ '^[a-f0-9]{64}$'),
  opportunity_id uuid NOT NULL,
  scoring_run_id uuid NOT NULL,
  scoring_fingerprint text NOT NULL CHECK (scoring_fingerprint ~ '^[a-f0-9]{64}$'),
  scoring_model_version text NOT NULL CHECK (scoring_model_version = 'opportunity-score/2.0.0'),
  template_id uuid,
  template_version_id uuid,
  template_checksum text CHECK (template_checksum IS NULL OR template_checksum ~ '^[a-f0-9]{64}$'),
  subject_hash text NOT NULL CHECK (subject_hash ~ '^[a-f0-9]{64}$'),
  body_hash text NOT NULL CHECK (body_hash ~ '^[a-f0-9]{64}$'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  article_id uuid,
  article_version integer CHECK (article_version IS NULL OR article_version > 0),
  article_snapshot_hash text CHECK (
    article_snapshot_hash IS NULL OR article_snapshot_hash ~ '^[a-f0-9]{64}$'),
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  reviewer text NOT NULL CHECK (length(btrim(reviewer)) > 0),
  reviewer_role text NOT NULL DEFAULT 'reviewer' CHECK (reviewer_role = 'reviewer'),
  notes text,
  decided_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, message_id, message_version, recipient_hash, subject_hash, body_hash, decision),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id),
  FOREIGN KEY (contact_id, tenant_id) REFERENCES outreach_contacts(id, tenant_id),
  FOREIGN KEY (opportunity_id, tenant_id) REFERENCES opportunities(id, tenant_id),
  FOREIGN KEY (scoring_run_id, tenant_id) REFERENCES opportunity_score_runs(id, tenant_id),
  FOREIGN KEY (template_id, tenant_id) REFERENCES outreach_templates(id, tenant_id),
  FOREIGN KEY (template_version_id, tenant_id) REFERENCES outreach_template_versions(id, tenant_id),
  FOREIGN KEY (article_id, tenant_id) REFERENCES research_articles(id, tenant_id),
  CHECK (
    (article_id IS NULL AND article_version IS NULL AND article_snapshot_hash IS NULL)
    OR (article_id IS NOT NULL AND article_version IS NOT NULL AND article_snapshot_hash IS NOT NULL)
  ),
  CHECK (decision <> 'APPROVED' OR notes IS NULL OR length(notes) <= 2000)
);
CREATE INDEX outreach_message_approvals_message_idx
  ON outreach_message_approvals (tenant_id, message_id, decided_at DESC);

CREATE TABLE outreach_message_approval_invalidations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  approval_id uuid NOT NULL,
  message_id uuid NOT NULL,
  message_version integer NOT NULL CHECK (message_version > 0),
  reason_code text NOT NULL CHECK (length(btrim(reason_code)) > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  invalidated_by text NOT NULL CHECK (length(btrim(invalidated_by)) > 0),
  invalidated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, approval_id),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (approval_id, tenant_id) REFERENCES outreach_message_approvals(id, tenant_id),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id)
);
CREATE INDEX outreach_message_approval_invalidations_message_idx
  ON outreach_message_approval_invalidations (tenant_id, message_id, invalidated_at DESC);

ALTER TABLE outreach_messages
  ADD CONSTRAINT outreach_messages_approval_fk
    FOREIGN KEY (approval_id, tenant_id) REFERENCES outreach_message_approvals(id, tenant_id);

-- ---------------------------------------------------------------------------
-- 7. Delivery events and relationship timeline (both append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE outreach_delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  message_id uuid,
  campaign_id uuid,
  provider text NOT NULL CHECK (length(btrim(provider)) > 0),
  provider_event_id text NOT NULL CHECK (length(btrim(provider_event_id)) > 0),
  event_type text NOT NULL CHECK (event_type IN (
    'accepted','delivered','deferred','failed','bounced','complaint','replied',
    'unsubscribed','delivery_unknown','suppressed')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  signature_verified boolean NOT NULL DEFAULT false,
  actor text NOT NULL CHECK (length(btrim(actor)) > 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, provider, provider_event_id),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id),
  FOREIGN KEY (campaign_id, tenant_id) REFERENCES outreach_campaigns(id, tenant_id)
);
CREATE INDEX outreach_delivery_events_message_idx
  ON outreach_delivery_events (tenant_id, message_id, occurred_at DESC);
CREATE INDEX outreach_delivery_events_type_idx
  ON outreach_delivery_events (tenant_id, event_type, created_at DESC);

CREATE TABLE outreach_relationship_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  contact_id uuid,
  opportunity_id uuid,
  campaign_id uuid,
  message_id uuid,
  backlink_id uuid,
  event_type text NOT NULL CHECK (length(btrim(event_type)) > 0),
  actor text NOT NULL CHECK (length(btrim(actor)) > 0),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (contact_id, tenant_id) REFERENCES outreach_contacts(id, tenant_id),
  FOREIGN KEY (opportunity_id, tenant_id) REFERENCES opportunities(id, tenant_id),
  FOREIGN KEY (campaign_id, tenant_id) REFERENCES outreach_campaigns(id, tenant_id),
  FOREIGN KEY (message_id, tenant_id) REFERENCES outreach_messages(id, tenant_id),
  FOREIGN KEY (backlink_id, tenant_id) REFERENCES backlinks(id, tenant_id),
  CHECK (contact_id IS NOT NULL OR opportunity_id IS NOT NULL OR campaign_id IS NOT NULL
    OR message_id IS NOT NULL OR backlink_id IS NOT NULL)
);
CREATE INDEX outreach_relationship_events_contact_idx
  ON outreach_relationship_events (tenant_id, contact_id, occurred_at DESC);
CREATE INDEX outreach_relationship_events_opportunity_idx
  ON outreach_relationship_events (tenant_id, opportunity_id, occurred_at DESC);
CREATE INDEX outreach_relationship_events_message_idx
  ON outreach_relationship_events (tenant_id, message_id, occurred_at DESC);

-- ---------------------------------------------------------------------------
-- 8. Row Level Security, FORCE RLS and append-only privileges
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'outreach_contacts','outreach_suppressions','outreach_template_versions',
    'outreach_message_revisions','outreach_message_approvals',
    'outreach_message_approval_invalidations','outreach_delivery_events',
    'outreach_relationship_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

REVOKE UPDATE, DELETE ON outreach_suppressions FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_template_versions FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_message_revisions FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_message_approvals FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_message_approval_invalidations FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_delivery_events FROM PUBLIC;
REVOKE UPDATE, DELETE ON outreach_relationship_events FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON outreach_contacts, outreach_campaigns,
      outreach_templates, outreach_messages TO autopilot_app;
    GRANT SELECT ON outreach_suppressions, outreach_template_versions,
      outreach_message_revisions, outreach_message_approvals,
      outreach_message_approval_invalidations, outreach_delivery_events,
      outreach_relationship_events TO autopilot_app;
    GRANT INSERT ON outreach_suppressions, outreach_template_versions,
      outreach_message_revisions, outreach_message_approvals,
      outreach_message_approval_invalidations, outreach_delivery_events,
      outreach_relationship_events TO autopilot_app;
    REVOKE UPDATE, DELETE ON outreach_suppressions, outreach_template_versions,
      outreach_message_revisions, outreach_message_approvals,
      outreach_message_approval_invalidations, outreach_delivery_events,
      outreach_relationship_events FROM autopilot_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    GRANT SELECT ON outreach_contacts, outreach_suppressions, outreach_campaigns,
      outreach_templates, outreach_template_versions, outreach_messages,
      outreach_message_revisions, outreach_message_approvals,
      outreach_message_approval_invalidations, outreach_delivery_events,
      outreach_relationship_events TO autopilot_test;
  END IF;
END $$;
