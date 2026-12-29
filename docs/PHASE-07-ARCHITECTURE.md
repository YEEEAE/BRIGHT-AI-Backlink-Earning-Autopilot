# PHASE 07 — Architecture and Integration

## State

P07 code and migration are present locally on top of base commit `1eefa60ddcac373102607e75b83fc5f51a7f742e`. The implementation is an uncommitted working-tree overlay. Unit tests pass; PostgreSQL integration could not run in the current sandbox and official Actions is failed. P07 is **PARTIAL / NOT ACCEPTED** until these gates pass.

## Boundaries and persistence

- `src/modules/opportunity-scoring-v2.mjs` owns the factor catalogue, evidence admissibility, freshness, formula, grade selection, veto validation, normalization and input fingerprint.
- `src/modules/opportunity-scoring-service.mjs` owns tenant-scoped idempotent runs, factor/veto persistence, audit, latest-score reference, paged history and approval invalidation.
- `src/modules/opportunities.mjs` owns opportunity lifecycle and calls the V2 service. New opportunities begin with `INSUFFICIENT_DATA`; the old weighted scoring implementation was removed. Existing persisted v1 values stay in place and default to `score_state=LEGACY_V1` after migration.
- Migration `0009_opportunity_scoring_v2.sql` is forward-only. It adds score state and latest-run metadata, append-only run/factor/veto tables, candidate promotion metadata, and a relation type for existing evidence. Tenant FKs include tenant identity; all scoring tables have RLS and FORCE RLS. Existing evidence storage/integrity checks remain authoritative.
- A unique `(tenant_id, opportunity_id, model_version, input_fingerprint)` constraint supports idempotent duplicate and concurrent score requests. The opportunity update and append-only details commit in the same tenant transaction.

## API and RBAC

- `POST /api/opportunities` creates an opportunity and its initial insufficient-data run in one transaction.
- `POST /api/opportunities/:id/score` scores or re-scores. `opportunity:score` is operator-only.
- `GET /api/opportunities/:id/scores` returns bounded, paginated history; `GET /api/opportunities/:id/scores/latest` returns factor explanations, contribution, missing requirements and vetoes. Both use `opportunity:scores:read` for operators and reviewers.
- Approval remains reviewer-only through `opportunity:approve`, and requires a current veto-free score with coverage ≥0.60. A changed fingerprint after approval clears approval metadata, returns the opportunity to `qualified` (or rejects it on veto), and writes the prior approval identity/time and invalidation reason to append-only audit. The score run history is unchanged.
- `POST /api/candidates/:id/promote` requires `opportunity:create`, an approved P06 candidate, evidence, publisher and valid target URL. Mapping is deterministic: brand/unlinked mention → `unlinked_mention`; broken link → `broken_link`; resource page → `resource_page`; editorial publication → `guest_article`; research reference → `digital_pr`. Promotion does not claim the link is earned and uses a unique opportunity key plus candidate promotion reference to avoid duplicates.

## P06 carryover

The API wraps analytics batch+job and candidate+evidence+normalization-job in the existing `ctx.transaction`, preserving tenant context and rollback. Candidate lifecycle is explicit; re-opening an approved candidate needs a reason and audit. CSV size is checked by UTF-8 byte length before CSV parsing, defaulting to 2 MiB through `AUTOPILOT_ANALYTICS_CSV_MAX_BYTES`; oversized preview/import yields 413. Actual PostgreSQL rollback/RLS proof remains pending.

## Operations and limits

No down migration framework is present in this repository; migration validation supports ordered forward-only migrations and checksum immutability. PostgreSQL migration application and tests were not run in this environment because Docker was unavailable and local PostgreSQL startup failed on shared-memory permission (`shmget ... Operation not permitted`). GitHub Actions run `52551037484` on base SHA `1eefa60...` failed without job steps or retrievable logs; its root cause is unknown. No production database or external service was touched. P08, P09 and P10 were not started.
