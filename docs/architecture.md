# Architecture

Standalone Node ≥22 ESM. The only runtime dependency is `pg` (PostgreSQL
adapter); there is no ORM. `src/platform.mjs` is the composition root:
`createPlatform()` owns the async storage adapter, fetcher and BRIGHT AI client.
Storage is selected by configuration: `AUTOPILOT_DATABASE_URL` selects the
PostgreSQL adapter (application role: non-owner, `NOBYPASSRLS`, RLS enforced);
when unset, the in-memory adapter is used for tests and is never durable.

`platform.tenant(id)` returns a context whose repositories/services run on a
tenant-scoped store (`src/core/store.mjs#scopedStore`). Every tenant operation
runs inside `runTenantOperation(tenantId, fn)`: on PostgreSQL this is a pooled
connection transaction that executes `set_config('app.tenant_id', $1, true)`
(local to the transaction), commits/rolls back, and resets the session setting
before returning the connection to the pool. The scoped store injects
`tenant_id`, filters reads, refuses cross-tenant get/update/delete and
cross-tenant references; the database enforces the same rules with composite
`(id, tenant_id)` foreign keys and `FORCE ROW LEVEL SECURITY` policies using
`NULLIF(current_setting('app.tenant_id', true), '')::uuid` (missing/empty
context matches no rows and rejects writes).

Queries are parameterized; table names are allowlisted and column names are
validated against `information_schema` before quoting. Database errors map to
domain errors (unique -> CONFLICT, FK/NOT NULL/CHECK -> VALIDATION_ERROR,
privilege/RLS -> FORBIDDEN, not found -> NOT_FOUND).

Research services (`src/research/`) were carried over from the local BRIGHT AI
Research Intelligence Engine build and decoupled: branding, site origin and
internal links are tenant config, the AI provider is OpenAI-compatible and
configurable, and the internal AIGAS metrics connector was removed — internal
data, if ever needed, must arrive through the BRIGHT AI API like everything
else.

Earning/outreach/monitoring (`src/modules/`) share the same store and audit
log. Policy (no paid/PBN/exchange links) is enforced in
`opportunities.policyViolation`, approval gates in service transitions, and
sending in `outreach.sendMessage` (approved opportunity + approved message +
config flag + injected sender adapter).

## Schema, migrations, RBAC, outbox, evidence

- Migrations (`migrations/0001`–`0004`) are immutable once applied. The engine
  (`src/core/db/migration-engine.mjs`) tracks `version`, `name`, `checksum`,
  `applied_at`, `applied_by` in `schema_migrations`, refuses a changed
  checksum, refuses missing registry files, refuses ordering gaps, applies
  each pending migration in its own transaction and reports status. The CLI is
  `src/core/db/migrate-cli.mjs` and is test-database-only: it requires
  `AUTOPILOT_TEST_DATABASE_URL`, a database name containing `test`, non-
  production `NODE_ENV`, and no match with configured production URLs.
- Roles (`scripts/db/roles.sql`, run once by a DBA): `autopilot_migrator` owns
  schema objects and runs DDL; `autopilot_app` is the runtime role (non-owner,
  `NOBYPASSRLS`, DML only, append-only tables read/insert); `autopilot_test`
  is a read-only test identity. No passwords are stored in the repository.
- RBAC (`src/core/rbac.mjs`): tenant-bound `tenant_actors` with `operator` or
  `reviewer` roles and separated permission sets. API keys are `apk_…` random
  secrets; only the SHA-256 hash is stored (`actor_api_keys.key_hash`), the
  raw key is returned once at issuance and never logged. Authentication
  resolves the identity via `app.lookup_key_hash` policies before a tenant is
  known. Platform-admin token (`AUTOPILOT_OPERATOR_TOKEN`) only guards
  provisioning routes; tenant resources require a tenant-bound actor key and
  `X-Tenant-Id` must match the identity's tenant. Approval/audit actors are the
  authenticated human identities, never a hardcoded operator string or the
  system job identity.
- Evidence contract (`src/core/evidence.mjs`): `evidence_records` stores every
  field of `evidence/1.0.0`, including `evidence_integrity` (sha256 over the
  canonical record). Records are re-verified on read; `MISSING` stays null,
  never zero, and is enforced by PostgreSQL CHECK constraints.
- Transactional outbox (`src/core/outbox.mjs`): `outbox_events` (tenant_id,
  event_type, aggregate_type, aggregate_id, idempotency_key, payload,
  payload_hash, status, attempts, max_attempts, run_after, locked_by,
  lease_expires_at, last_error, created_at, updated_at, completed_at) plus
  append-only `outbox_event_history`. Enqueue is atomic with the originating
  operation via the shared transaction; idempotency keys are unique per tenant
  and reusing a key with a different payload is refused. Lifecycle
  `pending -> processing -> completed` with lease reclaim, exponential
  backoff retry and dead-letter. No network send/publish happens in PHASE 04;
  the worker is PHASE 05.

Production path (not deployed here): decide hosting, provision roles out of
band, apply migrations to a dedicated database with the migrator role, set
`AUTOPILOT_DATABASE_URL` to the app role, and run a worker draining
`research_jobs` and `outbox_events`.
