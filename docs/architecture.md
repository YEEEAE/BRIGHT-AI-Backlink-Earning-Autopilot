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
log. Opportunity Scoring V2 is in `opportunity-scoring-v2.mjs` and its
transactional persistence service. It stores nine weighted factor records per
idempotent scoring run, with explicit evidence class, provenance, freshness,
missing reason and calculated contribution. A veto makes the run ineligible
regardless of its displayed numeric score. Approval requires a latest
veto-free run at 60% coverage. Re-scoring after approval clears approval and
records the previous decision in the append-only audit log. Outreach sending
still requires an approved opportunity, approved message, config flag and an
injected sender adapter.

## Schema, migrations, RBAC, outbox, evidence

- Migrations (`migrations/0001`–`0011`) are immutable once applied. The engine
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
  backoff retry and dead-letter. External providers remain disabled in PHASE
  05, regardless of local credentials or the legacy feature flag.

## Worker, scheduler and rate limits (PHASE 05)

`src/worker/main.mjs` runs the job worker, outbox dispatcher and optional
scheduler as separate loops in one worker process. Production operation
requires PostgreSQL; the in-memory adapter is rejected unless explicitly
enabled for an ephemeral demo. Job claims use an adapter-level atomic claim
(`FOR UPDATE SKIP LOCKED` on PostgreSQL), and handler writes plus lease-fenced
completion share one tenant transaction. Leases are renewed while handlers
run; completion and failure require the worker id, attempt number and an
unexpired lease. Retries are classified and use exponential backoff with
jitter, with a bounded attempt count and dead-letter state.

The scheduler uses UTC month and day buckets, scans active tenants only, and
deduplicates through tenant-scoped unique idempotency keys. Source revalidation
remains scheduled. Article-level `monthly_refresh` scheduling is disabled
because no article-specific refresh operation is defined; legacy queued jobs
fail permanently with `MONTHLY_REFRESH_UNIMPLEMENTED` rather than claiming
success or enqueueing another batch.

The outbox dispatcher claims only event types whose integration is enabled.
All built-in external integration types are hard-disabled in this phase, so
credentials and a feature flag cannot cause a network side effect. Events stay
pending until a separately accepted integration phase.

## Discovery and analytics (PHASE 06, partial)

`src/discovery/phase06.mjs` composes trusted-source review, CSV analytics
imports, provider registry, discovery candidates and AEO observations. New
tenant-owned tables use RLS and FORCE RLS. Source approval is distinct from
reliability and reachability. Import preview is side-effect free; partial
imports require explicit `accept_valid_rows: true`, persist row-numbered error
reports and store only valid metrics. GSC, GA4 and Bing remain separate
providers and units. Discovery candidates do not create outreach; approval
requires evidence and an authenticated reviewer. AEO captures are manual and
separate mentions from citations and unavailable observations.

No real providers are connected. External discovery providers default off.
Timeout and result-shape checks exist, but provider-specific quota enforcement
and health checks are still open. P06 remains partial because the P04/P05 CI
gate has not passed and final P06 CI evidence is absent; see
`PHASE-06-ARCHITECTURE.md` and `PHASE-06-CLOSURE.md`.

## Opportunity scoring (PHASE 07, implementation pending acceptance)

`migrations/0009_opportunity_scoring_v2.sql` adds tenant-owned append-only
scoring runs, factor details and veto records, plus latest-run and promotion
references. The factor weights are 20/15/10/10/10/10/5/10/10 (total 100).
Score is the weighted mean of fresh admissible factors; coverage is the sum of
their weights divided by 100. Missing data remains null and does not contribute.
Grades A/B/C require coverage of 0.80/0.70/0.60 and scores of 75/60/45;
adequately covered lower scores receive D. Below 0.60 the result is
`INSUFFICIENT_DATA`. Thresholds are provisional pending a reviewed calibration
dataset. Operator estimates are provisional and require reviewer action;
model inference is excluded from score and coverage. Candidate promotion
requires an approved candidate, attached evidence, publisher and target URL.
P07 status remains `IMPLEMENTED — CI BLOCKED` only if the full local unit and
PostgreSQL gates pass; without those gates the implementation status is
`PARTIAL — PostgreSQL and official CI evidence unavailable`.

Rate-limit buckets are shared through the storage adapter and keyed by a
hash. `X-Forwarded-For` is ignored unless the direct socket peer is in
`AUTOPILOT_TRUSTED_PROXIES`; old buckets are cleaned on a best-effort basis.
Worker, scheduler and rate-limit settings are listed in `.env.example`.

## Verification boundary

Local unit and isolated PostgreSQL integration runs are evidence for the
tested source revision only. They do not prove that GitHub Actions completed,
that production is configured, or that the system is released. Phase closure
records track those distinctions.

Production path (not deployed here): decide hosting, provision roles out of
band, apply migrations to a dedicated database with the migrator role, set
`AUTOPILOT_DATABASE_URL` to the app role, and run a worker draining
`research_jobs` and `outbox_events`.

## Content intelligence and editorial governance (PHASE 08, implemented — CI blocked)

`src/content/` implements tenant-scoped content briefs (`briefs.mjs`), durable
version-bound claim maps (`claims.mjs`), deterministic editorial validation
(`validation.mjs`, `editorial-validator/1.0.0`), append-only version/hash-bound
editorial approvals with invalidation history (`approval.mjs`), brief-driven
non-publishing generation (`generation.mjs`) and service-layer actor-role
resolution (`authority.mjs`). Migration `0010_content_intelligence.sql` adds
`research_content_briefs`, `research_article_claims`,
`research_editorial_validation_runs`, `research_article_approvals`,
`research_article_approval_invalidations` and `research_articles.brief_id`,
with composite `(id, tenant_id)` FKs, CHECK constraints, RLS + FORCE RLS and
append-only privilege blocks for validation/approval/invalidation tables.

Approval binding uses SHA-256 hashes over `content_html`, canonical JSON SEO,
sorted claim map snapshot and a composite article snapshot
(`article_id`, `article_version`, title, description, canonical, language,
content/seo/claim hashes). Validation runs, approvals and approval
invalidations are append-only in both the in-memory store and PostgreSQL.
Content changes (brief-driven or legacy regeneration) record append-only
invalidation rows; claims remain version-bound historical rows.

Publishing (`src/research/articles.mjs#publishArticle`) is gated in the service
layer, independent of the HTTP route: reviewer RBAC, a current claim map with
all mandatory claims `APPROVED`, all cited statistics still
`APPROVED_FOR_PUBLICATION`, a passing validation run matching the exact current
snapshot and an active non-invalidated approval bound to that snapshot and
validation report. Legacy articles without a brief/claim map cannot publish and
are not retroactively approved. Routes under `/api/content/...` expose briefs,
generation, claims review, validation, approval and approval history with
operator/reviewer separation.

Article pipeline fixes: original citation numbering preserved in methodology
after filtering; no arbitrary last-link fallback in `productLinksFor()`; safe
URL policies and escaping; script-safe JSON-LD serialization; Dataset
measurements limited to approved statistics; sitemap entries gated to published
articles with an active approval. See `PHASE-08-ARCHITECTURE.md`,
`PHASE-08-CONTENT-BRIEFS.md`, `PHASE-08-CLAIM-MAP.md`,
`PHASE-08-EDITORIAL-GOVERNANCE.md`, `PHASE-08-TEST-RESULTS.md` and
`PHASE-08-CLOSURE.md`.
