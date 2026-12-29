# PHASE 06 — Test Results

## Scope

Local source revision: working tree based on `3c371bc33f3abff007cf82d5e07b6846cfdb4aff` (`main`). The GitHub Actions run observed for that baseline was failed; the job exposed no execution steps and log retrieval returned 404. CI status remains failed/unexplained, not passed. No later commit or remote workflow run exists for these uncommitted P06 changes.

## Tests added

- Unit tests cover Arabic/quoted CSV parsing, date and numeric validation, duplicate detection, partial import confirmation and persisted error report, idempotent worker import, pending-source gating, provider disabled/missing-adapter behavior, candidate evidence/reviewer requirements, AEO status distinction and tenant isolation.
- PostgreSQL integration tests cover RLS/FORCE RLS and append-only evidence, import idempotency and tenant isolation, candidate evidence/review and tenant isolation, and pending-source gating.
- Fixtures are synthetic. No live analytics export or external provider is used.

## Results

- `npm run test:unit`: **105 PASS / 0 FAIL / 0 SKIP**.
- `AUTOPILOT_TEST_DATABASE_URL=postgresql://autopilot_app@127.0.0.1:55432/autopilot_phase06_test NODE_ENV=test npm test`: **129 PASS / 0 FAIL / 0 SKIP**, including PG-01–PG-24 against a local disposable PostgreSQL 14 database with migrations 0001–0008 applied.
- The first full DB attempt exposed a disposable-cluster role setup artifact (public schema CREATE privilege); the local test database ACL was corrected to the project’s documented non-owner app-role boundary, the leftover test table was removed, and the complete suite passed afterward. No test assertion was removed or weakened.

## Limits

PostgreSQL results from the disposable local test database do not prove GitHub Actions, production migration state, external provider behavior, or phase release. Provider-specific rate enforcement and health checks are not currently implemented and remain open acceptance items.
