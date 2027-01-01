# PHASE 08 — Test Results

## Environment and provenance

- Repository: `YEEEAE/BRIGHT-AI-Backlink-Earning-Autopilot`
- Branch: `main`
- Base commit (HEAD): `3a4b75c42631e9fcdca4b151befb35b7ba0c9363`
- P08 changes: uncommitted working-tree overlay based on the base commit; **no new commit SHA exists** and no commit/push was performed.
- Runtime: Node `v24.20.0`, npm `11.19.0` (`engines.node >= 22`), dependency `pg 8.23.1`.
- PostgreSQL: local PostgreSQL 16.9 (Homebrew), fresh disposable database `brightai_p08_test` owned by `autopilot_migrator`; roles provisioned with `scripts/db/roles.sql` (`autopilot_migrator` DDL owner, `autopilot_app` runtime non-owner NOBYPASSRLS, `autopilot_test` read-only).
- Migrations applied on the disposable database as `autopilot_migrator` via `src/core/db/migrate-cli.mjs`: `0001`, `0002`, `0003`, `0004`, `0005`, `0006`, `0007`, `0008`, `0009`, `0010` (10 migrations applied, 0 pending, 0 mismatched).
- No production database, external API, AI credits, outreach, publication or deployment was used. `.env` was never read or printed; `DATABASE_URL` and `DATABASE_URL_UNPOOLED` were unset for test commands.

## Commands and results

| Command | Result |
|---|---|
| `find src test -name '*.mjs' -print0 \| xargs -0 -n1 node --check` | **PASS** (syntax check) |
| `git diff --check` | **PASS** |
| `npm run test:unit` | **PASS — 122 tests, 122 pass, 0 fail, 0 skipped** (113 pre-existing + 9 P08 units) |
| `env -u DATABASE_URL -u DATABASE_URL_UNPOOLED NODE_ENV=test AUTOPILOT_TEST_DATABASE_URL=postgresql://autopilot_app@localhost:5432/brightai_p08_test npm test` | **PASS — 152 tests, 152 pass, 0 fail, 0 skipped** (122 unit + 30 PostgreSQL: PG-01..PG-30) |
| `env -u DATABASE_URL -u DATABASE_URL_UNPOOLED -u AUTOPILOT_TEST_DATABASE_URL npm test` | **PASS — 152 tests, 122 pass, 0 fail, 30 skipped** (PostgreSQL tests skip without a test DB URL) |
| Secret-pattern scan over new/modified P08 files (`apk_`, `sk-`, credentialed DB URLs, inline passwords) | **PASS — no matches** |

## PostgreSQL evidence (30/30 pass as `autopilot_app`)

- PG-01..PG-26 legacy suite passed on PostgreSQL 16.9 after migration `0010` was applied.
- PG-12 was updated to score the opportunity with a synthetic V2 scoring run before reviewer approval, aligning the test fixture with the P07 approval gate discovered when the PG suite was actually executed (P07 had previously reported these tests as skipped/not run).
- PG-27: P08 tables have RLS + FORCE RLS; append-only privileges false for validation runs, approvals and invalidations; claims update allowed; no rows without tenant context.
- PG-28: governed flow persists across a fresh adapter (briefs, claims, validation runs, approvals), cross-tenant reads return nothing, composite FKs reject cross-tenant claims/approvals, append-only SQL UPDATE/DELETE return `42501`.
- PG-29: concurrent approval submissions return one row, pending approval is not duplicate; regeneration invalidates prior approval; new version blocked without fresh approval; transaction rollback removes brief + validation writes; legacy article blocked from publication.
- PG-30: DB CHECK constraints reject `MISSING` claim set to `APPROVED`, `APPROVED` approval without validation run, `PROVIDER_METRIC` without provenance, and quantitative claim without statistic.

## CI status

- GitHub Actions run `53110457802` (workflow `CI`, job `test`) on base SHA `3a4b75c42631e9fcdca4b151befb35b7ba0c9363`: status `completed`, conclusion `failure`, job `steps: []`, URL `https://github.com/YEEEAE/BRIGHT-AI-Backlink-Earning-Autopilot/actions/runs/53110457802`.
- Recorded runner annotation: `The job was not started because your account is locked due to a billing issue.`
- This is an external GitHub account/billing blocker, not a P08 code result. Because P08 changes are uncommitted and push is not authorized, no CI run exists for the P08 overlay. P08 is therefore **IMPLEMENTED — CI BLOCKED**, not `ACCEPTED`.
- P07 remains `PARTIAL`; P08 does not close P07.
