# PHASE 08 — Content Briefs

## Purpose

Content briefs are the governed input for article generation. A brief states the topic, audience, problem, intent, format, target products, approved canonical destination, outline, required evidence/claims, internal link candidates, risks/exclusions and any metric estimates with explicit provenance. Articles generated from a brief carry `brief_id`; legacy articles keep `brief_id = NULL` and are not retroactively approved.

## Fields

Required: `topic_id`, `title` (≤300), `primary_subject` (≤500), `search_intent`, `intended_audience` (≤500), `user_problem` (≤2000), `content_format`, `proposed_canonical`.

Optional: `language` (default `ar`, BCP-47 pattern), `geographic_scope`, `target_products` (`firewall`, `human_gate`, `risk_engine`, `ledger`, `secure_chat`), `meta_description`, `primary_keyword`, `secondary_keywords`, `proposed_outline`, `required_evidence`, `required_claims`, `internal_link_candidates`, `editorial_requirements`, `content_risks`, `exclusions`, `metric_evidence`.

Allowed search intents: `informational`, `commercial_investigation`, `comparison`, `navigational`, `research`.

Allowed content formats: `original_research`, `industry_benchmark`, `data_report`, `evidence_backed_guide`, `technical_explainer`, `product_capability_explainer`, `comparison_methodology_report`, `reference_resource`.

## Validation rules

- `proposed_canonical` must be https, share the configured `AUTOPILOT_SITE_ORIGIN`, contain no query/fragment, and match `/research/<slug>/`. The slug is derived from this canonical; generation refuses if the configured origin no longer produces the same canonical.
- `internal_link_candidates` must each be an exact path present in configured `AUTOPILOT_INTERNAL_LINKS_JSON` (e.g. `[{ "keywords": [...], "label": "...", "path": "/products/test/" }]`) and pass the safe relative path check (no `//`, `..`, query/fragment or unsafe characters).
- `metric_evidence` accepts only `search_volume`, `keyword_difficulty`, `audience_size`; each supplied metric requires finite non-negative `value`, https `source_url`, and parseable `captured_at`. Bare numbers are rejected. Unsupplied metrics are returned as `unknown_metrics` — they stay unknown and are never invented.
- `required_claims` entries may be strings or `{ text, evidence_id?, provider_metric? }`. A `provider_metric` requires `evidence_id` and complete provenance (`provider`, `metric_definition`, `extracted_at`, `source_property`/`property`).

## Lifecycle

`draft → in_review → approved | rejected`; `draft`/`in_review`/`rejected` may be `archived`. Illegal transitions return conflict. `submit_review` requires `content_brief:submit_review` (operator); `approved`/`rejected` require `content_brief:review` (reviewer). Rejection requires a reason of at least 4 characters. Approval records `reviewed_by` and `reviewed_at` and re-validates the stored brief against current tenant configuration before transitioning. Approved briefs can generate articles but cannot be edited back to draft.

## Generation contract

`POST /api/content/briefs/:id/generate` (or `ctx.generation.generateFromBrief(briefId, { actor, role })`) requires an approved brief and at least one `APPROVED_FOR_PUBLICATION` statistic for the brief topic. The generated article:

- gets `brief_id`, title/description/language/canonical from the brief;
- links only approved statistics with citation numbers `[1..n]` preserved in findings, table and methodology;
- gets a durable claim map: one quantitative claim per statistic (`stat:<statistic_id>`) plus qualitative claims from `required_claims` (`required:<n>`);
- returns `evidence_gaps` for claims that remain `EVIDENCE_REQUIRED`/`NEEDS_REVIEW`/`MISSING`/`MODEL_INFERENCE` instead of guessing evidence;
- is always non-publishing; regeneration creates a revision, bumps `article_version`, resets a published article to `in_review`, keeps the canonical/slug and invalidates prior approvals via append-only invalidation rows.

## Storage

Table `research_content_briefs` in migration `0010`: tenant-scoped, unique `(id, tenant_id)`, composite FK to `research_topics(id, tenant_id)`, CHECK constraints for status, formats, canonical https shape and required reviewer fields on approval, RLS + FORCE RLS, and app-role DML grants. Mutable within tenant (not append-only); audit entries are written through the tenant audit log.
