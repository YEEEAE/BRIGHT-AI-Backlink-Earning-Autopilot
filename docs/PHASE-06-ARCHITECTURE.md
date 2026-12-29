# PHASE 06 — Architecture

## Decision and state

Local implementation is present, but phase status is **PARTIAL / CONDITIONAL**. The required P04/P05 GitHub Actions gate failed on the current baseline and is not proven green. No P06 release or phase closure is claimed. This implementation is local source only; there are no provider credentials, production migrations, external calls, publication, outreach, commits, or pushes.

## Boundaries

`src/discovery/phase06.mjs` composes four tenant-bound domains: trusted sources, analytics imports, discovery providers/candidates, and AEO observations. `src/platform.mjs` wires them into existing services and jobs. Existing research ingestion remains the source-fetch path and checks that a registry entry is both approved and enabled. Candidate discovery stays separate from outreach opportunities.

All new durable records carry `tenant_id`; PostgreSQL uses RLS and FORCE RLS. Tenant-owned references use composite foreign keys where a parent is referenced. `phase06_evidence` is append-only and follows `evidence/1.0.0`. API tenant context comes from authenticated actor identity, not request payloads. Reviewer actions are audited.

## Data paths

1. Source registration creates `pending_review`, disabled. An authenticated reviewer explicitly approves/rejects/disables it. Revalidation measures reachability only and does not change source reliability or approval.
2. Analytics preview is side-effect free. Import requires a clean preview or explicit `accept_valid_rows: true`; rejected row numbers and reasons persist in the batch. Worker processing stores only accepted metrics and finishes `completed` or `partial` idempotently.
3. Provider registry stores declared capabilities. External entries default disabled. Query requires an enabled record and an injected adapter; absence of an adapter fails closed. Adapter results are shape-checked and candidates remain subject to evidence and human review.
4. AEO observations are manual or trusted-file input. Mentions and citations are distinct states; an unavailable engine is not recorded as absent. Evidence is optional for raw observation capture but required for an evidence-backed citation assertion in reporting.

## Explicit implementation limits

- GSC, GA4, Bing and discovery provider APIs are not connected; CSV and manual evidence are the available inputs.
- Provider `rate_limit`, health-check, normalizer and error-classifier fields are registry metadata. The adapter contract currently enforces timeout and response shape, but does not execute provider health checks or provider-specific quota enforcement. Do not enable an external adapter until these controls and provider approval are implemented.
- No source seed list is approved by this phase. Existing source rows are pending and disabled after migration.
- Candidate evidence proves record integrity after capture, not source truth. Human review remains required.
- Local PostgreSQL acceptance does not prove GitHub Actions, production schema state, or release readiness.

## Source map

- `migrations/0006_discovery_analytics_aeo.sql` — base P06 schema, RLS, constraints.
- `migrations/0007_analytics_metric_tenant_dedupe.sql` — tenant-aware unique key matching scoped idempotency.
- `migrations/0008_analytics_import_error_report.sql` — persisted partial-import error report.
- `src/api/routes.mjs`, `src/worker/handlers.mjs`, `src/worker/payload-schemas.mjs` — API and existing worker integration.
- `docs/PHASE-06-TEST-RESULTS.md`, `docs/PHASE-06-CLOSURE.md` — evidence and unresolved gates.
