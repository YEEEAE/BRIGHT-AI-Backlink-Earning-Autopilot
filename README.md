# BRIGHT-AI-Backlink-Earning-Autopilot 

Independent AI-powered **Backlink Earning, Digital PR, Research Discovery,
Outreach Management, and Backlink Monitoring Platform**.

A standalone product, separated from the BRIGHT AI main repository. It has no
dependency on BRIGHT AI internal paths or code: integration with BRIGHT AI
(or any host site) happens only through a configurable, authenticated API
(`BRIGHT_AI_API_BASE_URL` + `BRIGHT_AI_API_KEY`), disabled until configured.

## What it does

| Module | Capability |
|---|---|
| **Research Discovery** | Source registry allowlist, SSRF-hardened fetching, fingerprint dedup, deterministic statistic-candidate detection (Arabic digits supported), optional AI extraction (provider-agnostic, structured output, grounding against prompt injection, disabled until a model is approved), three-layer fact verification (source / number / context), explainable source-reliability factors, article generation from APPROVED statistics only with a citation per number, SEO metadata (canonical, Open Graph, JSON-LD Article/Dataset/Breadcrumb). Source revalidation is scheduled; article-level monthly refresh is disabled until its operation is defined. |
| **Backlink Earning (P07 partial)** | Versioned nine-factor Opportunity Scoring V2 uses explicit provenance, freshness, weighted evidence coverage, missing-data reasons and hard vetoes. Discovery candidates remain separate until reviewer-approved and explicitly promoted. Approval requires a veto-free result with at least 60% coverage; score or evidence changes invalidate prior approval. P07 still requires PostgreSQL integration evidence and green official CI before acceptance. |
| **Outreach Management** | Campaigns, templates with strict variable rendering, drafts, per-message human approval. Sending requires ALL of: approved opportunity, approved message, `AUTOPILOT_OUTREACH_SENDING_ENABLED=true`, and a sender adapter wired in code (none ships enabled). Drafting never sends. |
| **Backlink Monitoring** | Register acquired links; checks verify the link is live on the source page, classify `rel` (dofollow / nofollow / sponsored / ugc), capture anchor text, and detect loss or change between append-only checks. |
| **Jobs** | Separate worker process, atomic claims, leases and renewal, attempt fencing, retry with jitter, dead-letter, tenant-scoped transactions, heartbeat/readiness and graceful shutdown. Article monthly refresh is intentionally disabled; source revalidation stays scheduled. |
| **Multi-tenancy** | Every tenant-owned row carries `tenant_id`; services are bound to a tenant-scoped async store that refuses cross-tenant reads, writes and references. PostgreSQL adapter uses a connection pool, transaction-local `app.tenant_id` context, composite `(id, tenant_id)` foreign keys and `FORCE ROW LEVEL SECURITY`. |
| **RBAC** | Tenant-bound actors (`operator`, `reviewer`) with separated permission sets; API keys stored as SHA-256 hashes only, returned once, never logged. Platform-admin token only guards provisioning. |
| **Transactional outbox** | Idempotent events enqueued in the same transaction as the originating write, lease claiming/renewal, exponential backoff retry, dead-letter, append-only history. External providers remain disabled in PHASE 05 even if credentials or a flag are present. |
| **Evidence contract** | `evidence_records` persists `evidence/1.0.0` fields with integrity digest re-verified on read; `MISSING` is explicit and never becomes zero. |
| **Discovery & data intelligence (P06)** | Trusted sources start pending/disabled; provider-separated GSC/GA4/Bing CSV imports retain preview/errors/provenance; discovery providers default disabled; candidates require evidence and human review; AEO observations distinguish mentions, citations and unavailable results. No external APIs are connected. |
| **Content intelligence & editorial governance (P08 implemented; acceptance blocked)** | Tenant-scoped content briefs with reviewer approval; durable per-version claim maps tied to approved statistics/evidence (MISSING/MODEL_INFERENCE never approved; provider metrics require provenance; estimates stay labeled); brief-driven non-publishing generation with explicit evidence gaps; deterministic editorial validation (`editorial-validator/1.0.0`) with append-only runs; append-only version/hash-bound reviewer approval; content changes invalidate prior approval; service-layer publish gate checks reviewer role, claim map, validation snapshot and active approval. Migration `0010`. Current HEAD P08 unit tests pass; PostgreSQL is blocked locally and the current CI run failed before steps. See `docs/PHASE-08-*.md`. |

## Requirements

- Node.js ≥ 22. Runtime dependency: `pg` only (no ORM).
- PostgreSQL when `AUTOPILOT_DATABASE_URL` is set (application role: non-owner,
  `NOBYPASSRLS`). Without it, the in-memory test adapter is used (not durable).
- Migrations live in `migrations/0001`–`0011`; role setup is
  `scripts/db/roles.sql`. P06 schema migrations are `0006`–`0008`; P07 scoring history is `0009`; P08 content briefs/claims/validation/approvals is `0010`; P09 outreach governance is `0011`.

## Run locally

```bash
cp .env.example .env   # set AUTOPILOT_OPERATOR_TOKEN at minimum
npm test               # unit/contract/security/tenancy tests (PG tests skip if no test DB)
npm run test:unit      # unit/contract/security/worker/scheduler/outbox/rate-limit tests
npm run check          # syntax + full test suite
npm start              # http://127.0.0.1:8787
```

PostgreSQL verification (isolated test database only — the CLI refuses anything
without "test" in the database name or matching a production URL):

```bash
psql -d postgres -f scripts/db/roles.sql
createdb -O autopilot_migrator brightai_p04_test
AUTOPILOT_TEST_DATABASE_URL=postgresql://autopilot_migrator@localhost:5432/brightai_p04_test \
  node src/core/db/migrate-cli.mjs
AUTOPILOT_TEST_DATABASE_URL=postgresql://autopilot_app@localhost:5432/brightai_p04_test \
  npm test
```

## API sketch

`GET /api/health` is public. Platform-admin routes require
`AUTOPILOT_OPERATOR_TOKEN` (`Authorization: Bearer …`). Tenant resources
require a tenant-bound **actor API key** (issued once via the provisioning
routes) and `X-Tenant-Id` must match that identity's tenant; each route checks
an RBAC permission (e.g. operators verify/ingest, reviewers approve/publish).
Publication is additionally gated in the service layer: reviewer role, current
version/hash-bound editorial approval, approved mandatory claims, approved
cited statistics and a passing validation run for the exact content snapshot
are all required.

```
POST /api/tenants                              create tenant (platform admin)
GET  /api/tenants                              list tenants (platform admin)
POST /api/tenants/:id/actors                   create actor (platform admin)
GET  /api/tenants/:id/actors                   list actors (platform admin)
POST /api/tenants/:id/actors/:actorId/keys     issue API key (returned once)
POST /api/tenants/:id/actors/:actorId/keys/:keyId/revoke
GET  /api/research/health                      tenant health + integration flags
POST /api/research/topics | registry | sources | ingest | verify | approve | reject
POST /api/research/generate-article | publish-article   (publish-article accepts push_to_bright_ai; governed publish gate applies)
GET  /api/research/statistics

# P08 content intelligence & editorial governance (tenant actor RBAC)
POST /api/content/briefs                       create brief (operator)
GET  /api/content/briefs | /api/content/briefs/:id
POST /api/content/briefs/:id/transition        submit_review (operator) / approved|rejected (reviewer)
POST /api/content/briefs/:id/generate          generate governed draft from an approved brief (operator)
GET  /api/content/articles/:id/claims
POST /api/content/articles/:id/claims/:claimId/review   approve|reject (reviewer) / request_evidence (operator)
POST /api/content/articles/:id/validate        deterministic editorial validation (append-only run)
GET  /api/content/articles/:id/validations | .../validations/latest
POST /api/content/articles/:id/approval        APPROVED|REJECTED (reviewer; version/hash-bound)
GET  /api/content/articles/:id/approval/current | .../approvals
POST /api/evidence | GET /api/evidence | GET /api/evidence?related_type=…&related_id=…
POST /api/opportunities                        create (starts INSUFFICIENT_DATA until evidence is scored)
GET  /api/opportunities?status=approved
POST /api/opportunities/:id/transition         { "to": "qualified" | "approved" | ... }
POST /api/opportunities/:id/score              score or re-score using explicit factor evidence
GET  /api/opportunities/:id/scores              paged scoring history
GET  /api/opportunities/:id/scores/latest       explain factors, coverage, missing data and vetoes
POST /api/candidates/:id/promote                explicit promotion after candidate review/evidence
POST /api/outreach/campaigns | templates | messages
GET  /api/outreach/messages
POST /api/outreach/messages/:id/submit|approve|reject|send|replied
POST /api/backlinks                            register acquired link
GET  /api/backlinks | /api/backlinks/summary | /api/backlinks/:id/history
POST /api/backlinks/:id/check                  live/rel/anchor verification
POST /api/jobs/enqueue | /api/jobs/drain
GET  /api/jobs
POST /api/outbox/events | GET /api/outbox/events | GET /api/outbox/events/:id | GET /api/outbox/events/:id/history
GET  /api/bright-ai/health                     proxied integration check (fail-closed if unconfigured)
```

## BRIGHT AI integration contract (expected, not assumed)

The client calls, with bearer auth and idempotency keys on writes:

- `GET  {BRIGHT_AI_API_BASE_URL}/health`
- `GET  {BRIGHT_AI_API_BASE_URL}/products`
- `POST {BRIGHT_AI_API_BASE_URL}/research/articles`
- `POST {BRIGHT_AI_API_BASE_URL}/backlinks/won`

These endpoints must be implemented/approved on the BRIGHT AI side before
enabling. Until `BRIGHT_AI_API_BASE_URL` and `BRIGHT_AI_API_KEY` are set,
every integration call fails closed with `FEATURE_DISABLED` and nothing is
sent. The key is never logged or included in error messages.

## Safety rules baked in

- No paid links, PBNs, link farms, spam comments, fake accounts/reviews, or
  reciprocal exchanges — policy-rejected at creation.
- No statistic without a traceable source; unverified statistics cannot be
  published; rejected statistics never appear in articles.
- Fetched web content is untrusted data: SSRF-hardened fetcher (https only,
  allowlist for research sources, private/metadata IP and DNS-rebinding
  refusal, per-redirect revalidation, size/time/type limits), and AI
  extraction drops any number not literally grounded in the source text.
- Human approval before outreach sending and before article publication.
- No secrets in code or git; `.env.example` contains placeholders only.

## Project layout

```
src/core/        config, errors, security (SSRF/rate-limit), schema,
                 tenant store, evidence contract, rbac, outbox
src/core/db/     postgres-adapter, memory-adapter, migration-engine, migrate-cli
src/research/    discovery, fetcher, extraction, verification, reliability,
                 articles, seo, refresh, jobs, repositories
src/modules/     opportunities, outreach, monitoring, brightai-client
src/discovery/   P06 trusted sources, imports, providers, candidates, AEO
src/api/         routes + zero-dependency HTTP server
src/platform.mjs composition root (multi-tenant, async storage)
migrations/      PostgreSQL schema + RLS + evidence/RBAC/outbox/P06 (0001–0008)
scripts/db/      roles.sql (migrator / app / test role separation)
test/            node --test suites (synthetic fixtures; PG integration when
                 AUTOPILOT_TEST_DATABASE_URL is set)
docs/            architecture + integration notes
```

## Status / current phase

- PostgreSQL adapter, RLS, RBAC, migration management, evidence persistence,
  worker, scheduler and outbox dispatcher have local unit and isolated
  PostgreSQL integration coverage. They are **not deployed**.
- `monthly_refresh` is disabled until an article-specific operation exists;
  source revalidation remains scheduled. External publication is disabled in
  PHASE 05 even when integration credentials or the feature flag are present.
- PHASE 04/05 closure is conditional on the updated GitHub Actions workflow
  completing successfully on the authorized repository revision. See
  `docs/PHASE-04-CLOSURE.md` and `docs/PHASE-05-CLOSURE.md` for current evidence.
- PHASE 06 local implementation is **PARTIAL**. Its P04/P05 stabilization
  gate remains failed/unexplained in GitHub Actions, and no final P06 CI run
  exists. See `docs/PHASE-06-CLOSURE.md` and `docs/PHASE-06-TEST-RESULTS.md`.
- No sender adapter (email provider) wired; outreach cannot send until one is
  implemented and enabled.
- No admin frontend, billing, or end-user auth UI (platform-admin provisioning
  token + tenant actor API keys only).
- AI extraction and the BRIGHT AI integration are unconfigured by design.
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
