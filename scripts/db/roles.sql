-- P04 role separation. Run once per PostgreSQL cluster by a DBA/superuser
-- (never applied automatically by the application). No passwords are stored
-- here: credentials are provisioned out-of-band for each environment.
--
--   autopilot_migrator : owns schema objects, runs migrations (DDL). Not used
--                        for application traffic. Still subject to FORCE RLS.
--   autopilot_app      : runtime application role. Non-owner, NOBYPASSRLS,
--                        DML only, RLS enforced, append-only tables read/insert.
--   autopilot_test     : test-only identity. Non-owner, NOBYPASSRLS, read-only;
--                        used by integration tests to verify catalog/grants/RLS.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_migrator') THEN
    CREATE ROLE autopilot_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_app') THEN
    CREATE ROLE autopilot_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'autopilot_test') THEN
    CREATE ROLE autopilot_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;
