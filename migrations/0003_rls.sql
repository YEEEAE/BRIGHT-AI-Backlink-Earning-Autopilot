-- Row Level Security: tenant isolation at the database layer.
-- Application must set the tenant inside a transaction:
--   BEGIN;
--   SET LOCAL app.tenant_id = '<tenant uuid>';
--   ...
--   COMMIT;
-- Missing/empty app.tenant_id yields NULL after NULLIF: policies then match
-- no rows and reject writes (no uuid cast error, no accidental access).
-- FORCE ROW LEVEL SECURITY applies the policies to the table owner too.
-- Operator role bypass is intentionally NOT granted here; provision roles
-- per environment and review before applying anywhere real. The app role
-- must be a non-owner without BYPASSRLS for isolation to hold.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'research_topics','research_source_registry','research_sources',
    'research_statistics','research_evidence','research_statistic_revisions',
    'research_articles','research_article_statistics','research_article_revisions',
    'research_verification_logs','research_jobs','opportunities',
    'outreach_campaigns','outreach_templates','outreach_messages',
    'backlinks','backlink_checks','audit_logs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) '
      'WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- Append-only history: no updates or deletes through the app role.
REVOKE UPDATE, DELETE ON research_verification_logs FROM PUBLIC;
REVOKE UPDATE, DELETE ON audit_logs FROM PUBLIC;
REVOKE UPDATE, DELETE ON backlink_checks FROM PUBLIC;
