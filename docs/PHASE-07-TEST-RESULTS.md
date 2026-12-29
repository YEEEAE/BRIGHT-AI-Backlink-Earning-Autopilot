# PHASE 07 — Test Results and Traceability

## Tested working-tree state

- Base commit: `1eefa60ddcac373102607e75b83fc5f51a7f742e` on `main`.
- P07 plus P06 carryover changes are an uncommitted working-tree overlay; it has no Git commit SHA. Results below apply to this overlay after the final local edits.
- Runtime: Node.js `v24.20.0` (project contract is Node.js `>=22`).
- PostgreSQL integration was not run. `AUTOPILOT_TEST_DATABASE_URL` was unset. No PostgreSQL migration was applied.

## Local checks

| Command | Result | Scope and limit |
|---|---|---|
| `npm run test:unit` | **113 passed, 0 failed, 0 skipped** | Unit, API contract, security, worker, P06 and P07 tests using the local test adapter. |
| `npm test` | **113 passed, 0 failed, 26 skipped** (139 total) | The 26 PostgreSQL integration tests, PG-01 through PG-26, skipped because `AUTOPILOT_TEST_DATABASE_URL` was unset. |
| `find src test -name '*.mjs' -print0 \| xargs -0 -n1 node --check` | **PASS** | Syntax check for all `.mjs` source and test files. |
| `git diff --check` | **PASS** | No whitespace errors in the working-tree diff. |

## PostgreSQL and CI gates

- Disposable PostgreSQL `16.9` startup was attempted locally, but the sandbox denied shared-memory initialization (`shmget ... Operation not permitted`). Docker was unavailable and no PostgreSQL listener was reachable on ports 5432 or 55432. No migration was applied; migration syntax, RLS, grants, tenant isolation, concurrency and rollback remain unverified.
- The latest observed GitHub Actions run for the base commit is `52551037484`, conclusion `failure`. Its job had no reported steps and log retrieval returned 404. Root cause is **UNKNOWN**; the run does not validate this uncommitted overlay.
- P07 acceptance remains **PARTIAL** until PostgreSQL integration passes on the final source state and the required official CI gate is green.

## Scope limits

No production database, external provider, analytics account, outreach, publisher, publication or deployment was used. No overall project completion percentage is calculated from these local checks. P08, P09 and P10 were not started.
