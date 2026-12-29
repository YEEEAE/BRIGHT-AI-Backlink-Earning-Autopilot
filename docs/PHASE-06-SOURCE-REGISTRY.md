# PHASE 06 — Trusted Source Registry

## Lifecycle

`POST /api/trusted-sources` registers a normalized HTTPS domain with status `pending_review` and `enabled=false`. Duplicate domains return the existing record. `GET /api/trusted-sources` lists registry entries; `?approved=true` returns only approved and enabled sources. Reviewer actions use `POST /api/trusted-sources/:id/review` with `decision` equal to `approved`, `rejected`, or `disabled`; rejection and disable require a reason. Approval records reviewer and time. Revalidation is queued through the existing worker at `POST /api/trusted-sources/:id/revalidate`.

Legacy source registration and fetch now require an approved, enabled registry row. Existing rows are migrated to pending/disabled; no real domains are auto-approved. `reliability_status` remains separate from approval and reachability. A successful HTTP check updates `last_verified_at`; it does not assert editorial reliability.

## Review rules

- Verify publisher identity, domain ownership/authority, source relevance, permitted discovery methods, licensing and privacy before approval.
- Do not approve from a synthetic fixture, domain name, HTTP reachability, or provider score alone.
- Review and disable/reject operations are written to audit logs.
- Feed URL must be HTTPS. Fetch remains restricted by the existing hardened fetcher and the approved source domain.
- Source records are tenant scoped. No seed import executes automatically; any future seed file should load as pending review.

## Current state

No source is approved by this phase. Local tests use clearly synthetic fixtures and reviewer actors. Approval in those tests is contract coverage only, not a real trusted-source decision.
