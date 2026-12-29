# PHASE 06 — Test Results and Traceability

## Current verification state

- Source checkout at the start of P07 work: `main`, base commit `1eefa60ddcac373102607e75b83fc5f51a7f742e`. P07 and P06 carryover fixes are an uncommitted working-tree overlay; no commit SHA exists for that overlay.
- Latest observed GitHub Actions run for the base commit: run `52551037484`, CI, `push`, created 2026-12-29 15:20:12 UTC; conclusion `failure`. Job `162593141023` had no steps, no retrievable logs (GitHub API log endpoint returned 404), and no runner assignment details in the returned job summary. The root cause is **UNKNOWN**; account, billing and infrastructure explanations are unverified.
- The repository had no reachable PostgreSQL on ports 5432/55432 and Docker daemon was unavailable. A local PostgreSQL 16.9 disposable-cluster startup attempt failed with `shmget ... Operation not permitted`; no migration was applied. PostgreSQL P06/P07 integration tests are therefore **BLOCKED**, not passed.

## Historical local results (reported in the earlier P06 record)

- The former document reported `npm run test:unit`: 105 PASS / 0 FAIL / 0 SKIP and `npm test`: 129 PASS / 0 FAIL / 0 SKIP on PostgreSQL 14, migrations 0001–0008, database `autopilot_phase06_test`.
- That report named base commit `3c371bc33f3abff007cf82d5e07b6846cfdb4aff` but did not record a content hash for its then-uncommitted P06 working-tree overlay. These counts are now **HISTORICAL / REPORTED**, not reproducible exact-SHA evidence for this checkout.
- The historical GitHub run 14 (`52537892183`) on commit `3c371bc33f3abff007cf82d5e07b6846cfdb4aff` also failed; its job exposed no steps and log download returned 404. It is separate from the newer run 15 above.

## P06 carryover outcome in this working tree

- Analytics batch creation and job enqueue share the tenant transaction in the API route.
- Candidate creation, evidence attachment, audit and normalization-job enqueue share the tenant transaction.
- Candidate lifecycle has an explicit transition matrix; reopening an approved candidate requires a reason and audit.
- CSV input is byte-checked before parsing, with configurable `AUTOPILOT_ANALYTICS_CSV_MAX_BYTES` (default 2 MiB) and HTTP/domain status 413.
- Unit tests exercise transaction rollback and CSV size boundaries. Their exact final counts are recorded in `PHASE-07-TEST-RESULTS.md`; PostgreSQL behavior remains unverified because the local test cluster could not start.

## Limits

No production database, external provider, real analytics export, publisher, outreach or publication was used. Local unit test success does not establish PostgreSQL transaction/RLS behavior or GitHub Actions success.
