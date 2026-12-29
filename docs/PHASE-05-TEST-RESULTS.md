# PHASE 05 — Test Results

## Local unit and component tests

- Command: `npm run test:unit`
- Runtime: Node.js 24.20.0 on macOS.
- Result: **94 passed, 0 failed, 0 skipped**.
- Coverage includes worker claim/lease/fencing/rollback/shutdown, scheduler UTC and duplicate suppression, monthly refresh disablement, outbox concurrency and disabled providers, and rate-limit concurrency/proxy spoofing.

## PostgreSQL integration tests

- Command: `AUTOPILOT_TEST_DATABASE_URL=... NODE_ENV=test node --test test/postgres-integration.test.mjs`
- Database: disposable `autopilot_p05_test`; role: non-owner `autopilot_app`.
- Result: **20 passed, 0 failed, 0 skipped**.
- Added database-backed checks cover concurrent job claims and reclaim, stale completion refusal, lease renewal, rollback on lost lease, concurrent outbox enqueue/claim, rate-limit increments, and independent scheduler deduplication with suspended tenants excluded.

## Combined local total

**114 passed, 0 failed, 0 skipped.**

The workflow targets Node 22; local execution used Node 24.20.0. GitHub Actions has not verified the modified workflow. The previous observed remote run (run 13, same commit) failed and its job logs were unavailable, so the failure cause is unknown.
