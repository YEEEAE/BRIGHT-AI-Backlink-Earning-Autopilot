# Architecture

Standalone Node ≥22 ESM, zero runtime dependencies. `src/platform.mjs` is the
composition root: `createPlatform()` owns the store, fetcher and BRIGHT AI
client; `platform.tenant(id)` returns services bound to a tenant-scoped store
(`src/core/store.mjs#scopedStore`) that injects `tenant_id`, filters reads,
and refuses cross-tenant get/update/delete and cross-tenant FK references.

Research services (`src/research/`) were carried over from the local BRIGHT AI
Research Intelligence Engine build and decoupled: branding, site origin and
internal links are tenant config, the AI provider is OpenAI-compatible and
configurable, and the internal AIGAS metrics connector was removed — internal
data, if ever needed, must arrive through the BRIGHT AI API like everything
else.

Earning/outreach/monitoring (`src/modules/`) share the same store and audit
log. Policy (no paid/PBN/exchange links) is enforced in
`opportunities.policyViolation`, approval gates in service transitions, and
sending in `outreach.sendMessage` (approved opportunity + approved message +
config flag + injected sender adapter).

Production path: implement a `pg` Pool adapter behind
`src/research/repositories.mjs` interfaces + module store calls, apply
`migrations/` to a dedicated database, set `app.tenant_id` per transaction
for RLS, and run a worker draining `research_jobs`.
