-- P04/P05 role separation. Run by a DBA/superuser (never applied
-- automatically by the application). No passwords are stored here:
-- credentials are provisioned out-of-band for each environment.
--
--   autopilot_migrator : owns schema objects, runs migrations (DDL). Not used
--                        for application traffic. Still subject to FORCE RLS.
--   autopilot_app      : runtime application role. Non-owner, NOBYPASSRLS,
--                        NOSUPERUSER, NOCREATEDB, NOCREATEROLE, DML only,
--                        RLS enforced, append-only tables read/insert.
--   autopilot_test     : test-only identity. Non-owner, NOBYPASSRLS, read-only;
--                        used by integration tests to verify catalog/grants/RLS.
--
-- Re-running this script is safe: it corrects unsafe attributes that may have
-- been left on an existing role and fails clearly when the caller lacks the
-- privileges required to make the correction (superuser is required to change
-- SUPERUSER/BYPASSRLS attributes).
--
-- Safe to run against the cluster from any database: role attributes and
-- memberships are cluster-wide. When connected to an application database it
-- also repairs object ownership, revokes DDL/ownership escapes and verifies
-- that the app/test roles own nothing and hold no unsafe memberships.

DO $$
DECLARE
  is_super boolean;
  needs_fix boolean;
BEGIN
  SELECT rolsuper INTO is_super FROM pg_roles WHERE rolname = current_user;
  SELECT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('autopilot_migrator', 'autopilot_app', 'autopilot_test')
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR NOT rolcanlogin)
  ) INTO needs_fix;
  IF NOT coalesce(is_super, false) AND (
    needs_fix OR NOT EXISTS (
      SELECT 1 FROM pg_roles WHERE rolname IN ('autopilot_migrator', 'autopilot_app', 'autopilot_test')
    )
  ) THEN
    RAISE EXCEPTION
      'roles.sql requires a superuser (current role %) to create or correct role attributes; no unsafe attributes were left unverified', current_user;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_migrator') THEN
    CREATE ROLE autopilot_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    CREATE ROLE autopilot_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    CREATE ROLE autopilot_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

-- Existing roles may have unsafe attributes from an earlier provisioning;
-- correct them explicitly (or fail clearly above when not superuser).
ALTER ROLE autopilot_migrator WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE autopilot_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE autopilot_test WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Strip every role membership from the application/test identities so they
-- cannot inherit migrator, superuser or BYPASSRLS privileges indirectly.
DO $$
DECLARE m record;
BEGIN
  FOR m IN
    SELECT r.rolname AS granted
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles u ON u.oid = am.member
    WHERE u.rolname IN ('autopilot_app', 'autopilot_test', 'autopilot_migrator')
      AND r.rolname NOT IN ('pg_database_owner')
  LOOP
    EXECUTE format('REVOKE %I FROM autopilot_app, autopilot_test, autopilot_migrator', m.granted);
  END LOOP;
END $$;

-- Database-level ownership and DDL privileges (current database only).
DO $$
DECLARE
  db record;
BEGIN
  FOR db IN
    SELECT d.datname, r.rolname AS owner
    FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
    WHERE r.rolname IN ('autopilot_app', 'autopilot_test')
  LOOP
    EXECUTE format('ALTER DATABASE %I OWNER TO autopilot_migrator', db.datname);
  END LOOP;
END $$;

-- Reassign any schema objects owned by the app/test identities (must be
-- migrated to the migrator role, never left owned by runtime roles).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
    WHERE r.rolname IN ('autopilot_app', 'autopilot_test')
      AND c.relnamespace = 'public'::regnamespace
  ) THEN
    REASSIGN OWNED BY autopilot_app, autopilot_test TO autopilot_migrator;
  END IF;
END $$;

-- Schema privileges: only the migrator may create objects; app/test get USAGE.
REVOKE CREATE ON SCHEMA public FROM PUBLIC, autopilot_app, autopilot_test;
GRANT USAGE ON SCHEMA public TO autopilot_app, autopilot_test;
GRANT CREATE ON SCHEMA public TO autopilot_migrator;

DO $$
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM autopilot_app, autopilot_test, PUBLIC', current_database());
END $$;

-- autopilot_test is read-only: remove every write privilege from all current
-- tables; autopilot_app loses DDL/sequence-heavy grants it never needs.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM autopilot_test', t.tablename);
    EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM autopilot_app', t.tablename);
    IF t.tablename IN ('research_verification_logs', 'audit_logs', 'backlink_checks',
      'evidence_records', 'outbox_event_history', 'schema_migrations') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM autopilot_app, autopilot_test', t.tablename);
      IF t.tablename <> 'schema_migrations' THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO autopilot_app', t.tablename);
      END IF;
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM autopilot_test', t.tablename);
  END LOOP;
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO autopilot_test', t.tablename);
  END LOOP;
END $$;

-- Verification: fail loudly if any required property is still unsafe.
DO $$
DECLARE r record;
  owned_count integer;
  unsafe_membership integer;
BEGIN
  FOR r IN
    SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin
    FROM pg_roles WHERE rolname IN ('autopilot_migrator', 'autopilot_app', 'autopilot_test')
  LOOP
    IF r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR NOT r.rolcanlogin THEN
      RAISE EXCEPTION 'unsafe role attributes remain on % (super=%, bypassrls=%, createdb=%, createrole=%, login=%)',
        r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole, r.rolcanlogin;
    END IF;
  END LOOP;

  SELECT count(*) INTO owned_count
  FROM pg_class c JOIN pg_roles owner_role ON owner_role.oid = c.relowner
  WHERE owner_role.rolname IN ('autopilot_app', 'autopilot_test')
    AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f');
  IF owned_count > 0 THEN
    RAISE EXCEPTION 'autopilot_app/autopilot_test still own % schema objects; run as a role able to REASSIGN OWNED', owned_count;
  END IF;

  SELECT count(*) INTO unsafe_membership
  FROM pg_auth_members am
  JOIN pg_roles granted_role ON granted_role.oid = am.roleid
  JOIN pg_roles member_role ON member_role.oid = am.member
  WHERE member_role.rolname IN ('autopilot_app', 'autopilot_test')
    AND (granted_role.rolsuper OR granted_role.rolbypassrls OR granted_role.rolname = 'autopilot_migrator');
  IF unsafe_membership > 0 THEN
    RAISE EXCEPTION 'autopilot_app/autopilot_test hold % unsafe role memberships', unsafe_membership;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_database d JOIN pg_roles owner_role ON owner_role.oid = d.datdba
    WHERE owner_role.rolname IN ('autopilot_app', 'autopilot_test')
  ) THEN
    RAISE EXCEPTION 'autopilot_app/autopilot_test own a database; ownership must be autopilot_migrator';
  END IF;
END $$;
