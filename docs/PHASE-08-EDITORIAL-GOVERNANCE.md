# PHASE 08 — Editorial Validation and Governance

## Deterministic validator (`editorial-validator/1.0.0`)

`src/content/validation.mjs#validateArticleContent` is deterministic and returns `{ validation_version, artifact ids, decision ('pass'|'fail'), critical_failure_count, warning_count, checks, passed_checks, failed_checks, warnings, missing_evidence, claim_issues, recommended_actions, content_sha256, seo_sha256, claim_map_hash, snapshot_sha256, validated_at, report_hash }`.

Checks:

1. `brief_completeness` — brief exists, is approved, belongs to the article topic, has reviewer identity/time, required fields and valid intent/format/products/language.
2. `title_and_description` — non-empty and bounded length.
3. `heading_hierarchy` — exactly one `h1` first, no level skips, no empty headings.
4. `claim_map_present` — claims exist for the current article version with unique keys.
5. `claim_evidence_integrity` — mandatory claims approved; approved claims carry reviewer/time; `MISSING`/`MODEL_INFERENCE` never approved; quantitative claims reference `APPROVED_FOR_PUBLICATION` statistics and preserve source URL; provider provenance complete; `FACT_VERIFIED` qualitative claims reference verified evidence with excerpt/source URL; estimates have explanations.
6. `numeric_claim_coverage` — every linked statistic has a quantitative claim; every visible numeric token not inside citation markers must trace to brief text, claim text/evidence/provenance, cited statistics or source labels. Unsupported numbers fail.
7. `citation_integrity` — citation numbers contiguous from 1; linked statistics exist and match their source records over https; citation markers in content resolve; each link is referenced; claim citation numbers match links.
8. `citation_numbering_consistency` — methodology markers equal original citation numbers and include every statistic that carries methodology text.
9. `methodology_and_limitations` — methodology heading and limitations statement required.
10. `source_context` — cited statistics have source record and source excerpt; measurement context and sample size produce warnings when incomplete.
11. `canonical_consistency` — canonical is https on configured origin matching `/research/<slug>/`, matches `seo.canonical`, Open Graph URL, Article `mainEntityOfPage`, breadcrumb final item, and no duplicate canonical within tenant.
12. `internal_link_relevance` — anchors are safe, internal links are approved configured paths, external links are https with `rel=noopener`, javascript/data/vbscript and unsafe paths fail; unused brief candidates warn.
13. `language_consistency` — `lang`/`dir` match article language; Arabic content ratio warning.
14. `duplicate_content` — identical content fails; Jaccard token similarity ≥0.90 fails, ≥0.75 warns.
15. `json_ld_validity` — Article/BreadcrumbList present, Dataset present when statistics exist, schema.org context, no fabricated rating/review/offer keys, script-safe serialization, Dataset measurements exactly match linked approved statistics, no personal authorship fabricated.
16. `seo_metadata` — title/description/Open Graph/Twitter present and consistent; unpublished article invents no `datePublished`/`article:published_time`.
17. `html_safety` — non-empty, no forbidden tags (`script`, `iframe`, `object`, `embed`, `form`, `base`), no event handler attributes, unsafe URL protocols or style expressions.
18. `content_size` — bounded by 500,000 chars; very short content warns.

Any critical failure sets `decision = 'fail'`; a warning never masks a failure. Every validation call inserts an append-only `research_editorial_validation_runs` row with the hashes, report JSON and `report_hash`.

## Approval (`src/content/approval.mjs`)

`approvals.decide(articleId, { decision, actor, role, notes })`:

- Requires reviewer permission: `article:approve_publication` for `APPROVED`, `article:reject_publication` for `REJECTED`.
- Computes the current snapshot hashes from the article and current-version claims.
- For `APPROVED`: requires a non-empty claim map, every mandatory claim `APPROVED`, every cited statistic `APPROVED_FOR_PUBLICATION`, at least one cited statistic, and a passing validation run for the current version whose hashes equal the current snapshot and whose stored report hash verifies. It inserts an append-only approval row bound to version, content/seo/claim/snapshot hashes, claim count, `validation_run_id` and `validation_report_hash`, reviewer, reviewer role `reviewer`, notes and `decided_at`. Duplicate/concurrent submissions resolve via unique `(tenant_id, article_id, article_version, snapshot_sha256, decision)` and return the existing row with `deduplicated: true`.
- For `REJECTED`: requires notes ≥4 characters; records the rejection append-only with the latest validation run if any, otherwise a deterministic rejection hash.
- Approval/invalidation rows are append-only (store refuses update/delete; PostgreSQL revokes UPDATE/DELETE from PUBLIC and the app role).

`currentApproval(articleId)` returns current hashes, the active non-invalidated approval matching the current snapshot, and the passing validation run id. `listApprovals` includes an `invalidated` flag and invalidation row.

## Invalidation

`invalidateActiveApprovals(store, articleId, { reason, actor, now })` records one append-only `research_article_approval_invalidations` row per active approval not yet invalidated. Brief-driven and legacy regeneration call it before/with the version bump; the reason states the content changed. Approvals themselves are never edited or deleted.

## Publish gate (`publishArticle` service layer)

The gate runs in `src/research/articles.mjs` (not only the HTTP route):

1. Resolve actor role and require `article:approve_publication` (reviewer). Operators are refused with forbidden.
2. Re-check every cited statistic is still `APPROVED_FOR_PUBLICATION` (`not approved; publish refused`).
3. Require a current-version claim map; every mandatory claim must be `APPROVED`; quantitative claims must reference linked statistics. Legacy articles without claims are refused and keep their status.
4. Compute current `snapshot_sha256`; require a passing validation run matching exact content/seo/claim/snapshot hashes with verified report hash.
5. Require an active (non-invalidated) `APPROVED` approval for the exact current version and snapshot, whose bound validation run is passing, matches the snapshot and has matching report hash.
6. Only then set `publication_status = 'published'`, `published_at` (preserve if set), `last_reviewed_at`, `next_review_at` (+30 days) and log approval/version/snapshot details.

Content edits after validation/approval alter `content_sha256`/`snapshot_sha256` and cause refusal. Approval invalidation rows also cause refusal. The `POST /api/research/publish-article` route passes the authenticated actor and role into the service.

## Transaction and isolation guarantees

- All P08 services run on the tenant-scoped store; `ctx.transaction()` recreates the context over the transaction adapter so brief→generate→validate→approve→publish writes can commit or roll back atomically.
- PostgreSQL: `FORCE ROW LEVEL SECURITY` tenant policy `tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`; composite `(id, tenant_id)` FKs for briefs/topics, claims/articles/statistics, validation runs/articles, approvals/articles/validation runs, invalidations/approvals/articles; cross-tenant references fail at the database and in-memory adapter.
- Append-only tables: `research_editorial_validation_runs`, `research_article_approvals`, `research_article_approval_invalidations`.
- Mutable tenant tables: `research_content_briefs`, `research_article_claims`.
