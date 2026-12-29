# PHASE 04 — Test Results

## Scope and environment

- Revision tested locally: working tree based on `85000d96466ce901e34eccf85e299bb8b0624839` (`main`).
- PostgreSQL: disposable local PostgreSQL 14 cluster; database `autopilot_p05_test`.
- Migration role: `autopilot_migrator`; integration connection: non-owner `autopilot_app` (`NOBYPASSRLS`).
- Migrations `0001`–`0005` applied with `0001`–`0005` all applied, zero pending, zero checksum mismatches.
- No production database was contacted.

## Results

The 20 PostgreSQL integration tests passed, including role separation, forced RLS, cross-tenant isolation, API-key revocation, evidence persistence, outbox atomicity/history, concurrent job/outbox claims, retry fencing, and shared rate-limit concurrency.

The complete local suite passed 114 tests: 94 unit/contract/security tests and 20 PostgreSQL integration tests; 0 failures and 0 skipped tests in the combined run.

## Limits

These results are local evidence. GitHub Actions has not verified the updated workflow. The latest observed remote run for this commit was CI run 13 with conclusion `failure`; the connector returned no step details and the log endpoint returned 404, so its cause is unknown. The Phase 04 gate remains open until GitHub Actions runs the updated workflow successfully.
