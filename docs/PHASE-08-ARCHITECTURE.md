# PHASE 08 — Content Intelligence & Editorial Governance Architecture

## Verdict

**IMPLEMENTED — POSTGRESQL BLOCKED / CI FAILED BEFORE STEPS.** P08 code and migration `0010` are present in committed source. Current verification targeted HEAD `0880a11c8be5a9b835190786664aa1e8aae0f133` on `main`: P08 unit tests pass, PostgreSQL is unavailable locally, and CI run `53120685732` failed before reporting steps (root cause unknown). P08 is not `ACCEPTED`; P07 remains `PARTIAL`. Current HEAD also contains earlier committed P09 work, which was not modified in this P08 task.

## Scope delivered

| Area | Implementation |
|---|---|
| Content briefs | `src/content/briefs.mjs`: tenant-scoped briefs, explicit lifecycle (`draft → in_review → approved/rejected/archived`), reviewer identity/timestamp, canonical restricted to configured `siteOrigin` + `/research/<slug>/`, internal-link candidates restricted to configured approved paths, metric estimates only with `source_url` + `captured_at` provenance, unknown metrics reported as unknown. |
| Durable claim map | `src/content/claims.mjs`: `research_article_claims` per article version/claim key, quantitative claims tied to an existing `VERIFIED`/`APPROVED_FOR_PUBLICATION` statistic, qualitative claims tied to evidence records, provider metric provenance (`provider`, `metric_definition`, `extracted_at`, `source_property`/`property`), `MISSING`/`MODEL_INFERENCE` can never become `APPROVED`, estimates remain labeled. |
| Brief-driven generation | `src/content/generation.mjs`: approved brief + approved statistics only; emits article and claim proposal map; unresolved required claims stay `EVIDENCE_REQUIRED` with explicit `evidence_gaps`; regeneration bumps `article_version`, preserves canonical/slug, records an article revision and invalidates active approvals. Never auto-approves or publishes. |
| Deterministic editorial validation | `src/content/validation.mjs` (`editorial-validator/1.0.0`): 18 checks covering brief completeness, title/description, heading hierarchy, claim presence/evidence integrity, numeric claim coverage, citation integrity, methodology citation numbering, methodology/limitations, source context, canonical consistency, internal/outbound link policy, language/direction metadata, duplicate/near-duplicate content, JSON-LD validity/safety/Dataset accuracy, SEO metadata, HTML safety and size. Critical failures block approval; warnings never hide failures. Validated content/SEO/claim snapshot hashes and report hash are stored in append-only runs. |
| Editorial approval | `src/content/approval.mjs`: reviewer-only append-only approvals bound to `(article_id, article_version, content_sha256, seo_sha256, claim_map_hash, snapshot_sha256)` and a passing validation run; rejection requires a note; concurrent duplicate submissions resolve through the unique constraint and return the existing row; content changes invalidate via append-only `research_article_approval_invalidations` rows. |
| Service-layer publish gate | `src/research/articles.mjs#publishArticle`: resolves actor role (via `src/content/authority.mjs`), requires `article:approve_publication` (reviewer), re-checks all cited statistics are `APPROVED_FOR_PUBLICATION`, requires a claim map with every mandatory claim `APPROVED`, requires a passing validation run matching the exact current snapshot and an active non-invalidated approval bound to that snapshot + validation run/report hash. Legacy articles without a claim map cannot publish and their status is not relabeled. |
| Migration `0010` | `migrations/0010_content_intelligence.sql`: five tenant tables, composite `(id, tenant_id)` FKs, status/evidence/hash CHECK constraints, `research_articles.brief_id` composite FK, RLS + FORCE RLS with `tenant_isolation`, append-only `REVOKE UPDATE, DELETE` and app-role `SELECT, INSERT` grants. |
| API + RBAC | `src/api/routes.mjs` `/api/content/...` routes; `src/core/rbac.mjs` separates operator drafting/generation/validation/evidence-request from reviewer brief/claim approval, editorial approval, rejection and publication. |

## Modules and composition

`src/platform.mjs#buildTenantContext` wires `briefs`, `claims`, `validation`, `approvals` and `generation` alongside `articles`, all bound to the tenant-scoped store (`scopedStore`), so `ctx.transaction()` rebuilds the same services over the transaction-bound adapter.

### Service-layer authority

Routes enforce RBAC permissions, and services additionally resolve the actor role through `src/content/authority.mjs` (`assertActorPermission`) for:

- brief creation/transitions;
- claim creation/review/request-evidence;
- validation execution;
- brief-driven generation;
- editorial approval/rejection/invalidation;
- article publication.

An actor is resolved either from an explicit role supplied by the authenticated route identity or from the active `tenant_actors` row by name. An unknown actor with no role is refused.

## Hash binding design (`src/content/constants.mjs`)

- `content_sha256 = sha256(content_html)`
- `seo_sha256 = sha256(stableStringify(seo))`
- `claim_map_hash` over the sorted claim map snapshot (claim key/text/type/section/citation/statistic/evidence/evidence excerpt/source URL/evidence class/status/provenance/explanation/mandatory/reviewer/reviewed_at/review note)
- `snapshot_sha256 = sha256(stableStringify({ article_id, article_version, title, description, canonical_url, language, content_sha256, seo_sha256, claim_map_hash }))`

All validation runs, approvals and approval invalidations are append-only at both the store layer (`APPEND_ONLY` in `src/core/store.mjs`) and the PostgreSQL privilege layer.

## API surface (tenant actor key + matching `X-Tenant-Id`)

| Method | Path | Permission |
|---|---|---|
| POST | `/api/content/briefs` | `content_brief:create` (operator) |
| GET | `/api/content/briefs` | `content_brief:read` |
| GET | `/api/content/briefs/:id` | `content_brief:read` |
| POST | `/api/content/briefs/:id/transition` | `content_brief:submit_review` (operator) or `content_brief:review` (reviewer) by decision |
| POST | `/api/content/briefs/:id/generate` | `article:generate_from_brief` (operator) |
| GET | `/api/content/articles/:id/claims` | `claim:read` |
| POST | `/api/content/articles/:id/claims/:claimId/review` | `claim:review` (reviewer) or `claim:request_evidence` (operator) by decision |
| POST | `/api/content/articles/:id/validate` | `editorial:validate` |
| GET | `/api/content/articles/:id/validations` | `editorial:read` |
| GET | `/api/content/articles/:id/validations/latest` | `editorial:read` |
| POST | `/api/content/articles/:id/approval` | `article:approve_publication` (APPROVED) or `article:reject_publication` (REJECTED), reviewer only |
| GET | `/api/content/articles/:id/approval/current` | `article_approval:read` |
| GET | `/api/content/articles/:id/approvals` | `article_approval:read` |
| POST | `/api/research/publish-article` | `article:approve_publication` (existing route, now service-gated by the P08 snapshot/approval gate) |

Pagination is bounded (`per_page` clamped to 1–100); tenant id always comes from the authenticated identity, never from a request body.

## Defects fixed in the research article pipeline

- **Methodology citation numbering**: legacy and brief-driven renderers now preserve each statistic's original citation number after filtering statistics without methodology text (`[2]` stays `[2]`, never becomes `[1]`).
- **`productLinksFor()` arbitrary last-link fallback removed**: only contextually matched, safe configured paths are returned; no match yields no related-links section.
- **Unsafe URLs**: internal-link/canonical inputs are validated against the configured origin and approved paths; external anchors must be https; `javascript:`/`data:` and unknown protocols fail validation; values are escaped.
- **JSON-LD script-escape safety**: `serializeJsonLd()` escapes `<`, `>`, `&`, U+2028/U+2029 so titles/excerpts cannot break out of `</script>`.
- **Dataset schema accuracy**: `buildSeo()` emits `Dataset.variableMeasured` only from `APPROVED_FOR_PUBLICATION` statistics and omits `datePublished`/`article:published_time` for unpublished drafts.
- **Sitemap eligibility**: `sitemapEntries(articles, { approvedArticleIds })` lists only published, non-empty, https-canonical articles with an active approval for the current snapshot (`approvals.approvedArticleIds()`).
