# BRIGHT-AI-Backlink-Earning-Autopilot 

Independent AI-powered **Backlink Earning, Digital PR, Research Discovery,
Outreach Management, and Backlink Monitoring Platform**.

A standalone product, separated from the BRIGHT AI main repository. It has no
dependency on BRIGHT AI internal paths or code: integration with BRIGHT AI
(or any host site) happens only through a configurable, authenticated API
(`BRIGHT_AI_API_BASE_URL` + `BRIGHT_AI_API_KEY`), disabled until configured.

## What it does

| Module | Capability |
|---|---|
| **Research Discovery** | Source registry allowlist, SSRF-hardened fetching, fingerprint dedup, deterministic statistic-candidate detection (Arabic digits supported), optional AI extraction (provider-agnostic, structured output, grounding against prompt injection, disabled until a model is approved), three-layer fact verification (source / number / context), explainable source-reliability factors, article generation from APPROVED statistics only with a citation per number, SEO metadata (canonical, Open Graph, JSON-LD Article/Dataset/Breadcrumb), monthly refresh proposals with stable canonicals. |
| **Backlink Earning** | Natural-link opportunities (directories, resource pages, guest articles, Digital PR, unlinked mentions, broken links, partnerships, community) with explainable scoring from operator-supplied signals only — missing signals score 0 and are named, never invented. Paid links, reciprocal exchanges, PBN/link-farm/spam networks are hard-rejected by policy. Lifecycle: `discovered → qualified → approved → in_outreach → won/lost`, with a human approval gate. |
| **Outreach Management** | Campaigns, templates with strict variable rendering, drafts, per-message human approval. Sending requires ALL of: approved opportunity, approved message, `AUTOPILOT_OUTREACH_SENDING_ENABLED=true`, and a sender adapter wired in code (none ships enabled). Drafting never sends. |
| **Backlink Monitoring** | Register acquired links; checks verify the link is live on the source page, classify `rel` (dofollow / nofollow / sponsored / ugc), capture anchor text, and detect loss or change between append-only checks. |
| **Jobs** | Idempotency keys, lease locking, retry with backoff, dead-letter. Handlers for discovery, ingestion, extraction, verification, article generation, monthly refresh, source revalidation, backlink checks. |
| **Multi-tenancy** | Every tenant-owned row carries `tenant_id`; services are bound to a tenant-scoped store that refuses cross-tenant reads, writes and references. PostgreSQL migrations include RLS tenant-isolation policies. Ready to grow into a multi-tenant SaaS without a rewrite; no billing/auth UI yet. |

## Requirements

- Node.js ≥ 22. Zero runtime dependencies.
- PostgreSQL only when you move beyond the in-memory store adapter
  (migrations in `migrations/`; the repository layer is the swap point).

## Run locally

```bash
cp .env.example .env   # set AUTOPILOT_OPERATOR_TOKEN at minimum
npm test               # 37 tests: unit, integration, security, tenancy
npm start              # http://127.0.0.1:8787
```

## API sketch

Operator token (`Authorization: Bearer …`) on everything except
`GET /api/health`; tenant scope via `X-Tenant-Id` header.

```
POST /api/tenants                              create tenant
GET  /api/research/health                      tenant health + integration flags
POST /api/research/topics | registry | sources | ingest | verify | approve | reject
POST /api/research/generate-article | publish-article   (publish-article accepts push_to_bright_ai)
POST /api/opportunities                        create (scored; policy violations auto-rejected)
GET  /api/opportunities?status=approved
POST /api/opportunities/:id/transition         { "to": "qualified" | "approved" | ... }
POST /api/outreach/campaigns | templates | messages
POST /api/outreach/messages/:id/submit|approve|reject|send|replied
POST /api/backlinks                            register acquired link
POST /api/backlinks/:id/check                  live/rel/anchor verification
GET  /api/backlinks/summary | /api/backlinks/:id/history
POST /api/jobs/enqueue | /api/jobs/drain
GET  /api/bright-ai/health                     proxied integration check (fail-closed if unconfigured)
```

## BRIGHT AI integration contract (expected, not assumed)

The client calls, with bearer auth and idempotency keys on writes:

- `GET  {BRIGHT_AI_API_BASE_URL}/health`
- `GET  {BRIGHT_AI_API_BASE_URL}/products`
- `POST {BRIGHT_AI_API_BASE_URL}/research/articles`
- `POST {BRIGHT_AI_API_BASE_URL}/backlinks/won`

These endpoints must be implemented/approved on the BRIGHT AI side before
enabling. Until `BRIGHT_AI_API_BASE_URL` and `BRIGHT_AI_API_KEY` are set,
every integration call fails closed with `FEATURE_DISABLED` and nothing is
sent. The key is never logged or included in error messages.

## Safety rules baked in

- No paid links, PBNs, link farms, spam comments, fake accounts/reviews, or
  reciprocal exchanges — policy-rejected at creation.
- No statistic without a traceable source; unverified statistics cannot be
  published; rejected statistics never appear in articles.
- Fetched web content is untrusted data: SSRF-hardened fetcher (https only,
  allowlist for research sources, private/metadata IP and DNS-rebinding
  refusal, per-redirect revalidation, size/time/type limits), and AI
  extraction drops any number not literally grounded in the source text.
- Human approval before outreach sending and before article publication.
- No secrets in code or git; `.env.example` contains placeholders only.

## Project layout

```
src/core/        config, errors, security (SSRF/rate-limit), schema, tenant store
src/research/    discovery, fetcher, extraction, verification, reliability,
                 articles, seo, refresh, jobs, repositories
src/modules/     opportunities, outreach, monitoring, brightai-client
src/api/         routes + zero-dependency HTTP server
src/platform.mjs composition root (multi-tenant)
migrations/      PostgreSQL schema + RLS (0001–0003)
test/            node --test suites (synthetic fixtures only)
docs/            architecture + integration notes
```

## Status / not yet built

- In-memory store adapter only; PostgreSQL adapter behind the same repository
  interfaces is the production step (migrations provided, not applied anywhere).
- No sender adapter (email provider) wired; outreach cannot send until one is
  implemented and enabled.
- No cron/scheduler process; jobs drain on demand or via your scheduler.
- No admin frontend, billing, or end-user auth (operator token only).
- AI extraction and the BRIGHT AI integration are unconfigured by design.
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
# BACKLINK-EARNING-AUTOPILOT
