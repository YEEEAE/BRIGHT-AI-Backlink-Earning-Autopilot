# PHASE 08 — Claim Map and Evidence Rules

## Purpose

Every factual statement intended for publication is represented as a durable claim row bound to an article version. Claims are reviewed individually by a reviewer before editorial approval; validation and the publish gate refuse publication when any mandatory claim is not `APPROVED`.

## Claim model

Stored in `research_article_claims` (migration `0010`):

- identity/scope: `article_id`, `article_version`, `claim_key` (unique per tenant + article + version), `claim_text`, `claim_type` (`quantitative` | `qualitative`), `section_ref`, `citation_no`, `mandatory`;
- evidence binding: `statistic_id`, `evidence_id`, `evidence_excerpt`, `source_url`, `evidence_class` (`FACT_VERIFIED`, `PROVIDER_METRIC`, `OPERATOR_ESTIMATE`, `MODEL_INFERENCE`, `MISSING`), `provenance`;
- review state: `verification_status` (`DRAFT`, `EVIDENCE_REQUIRED`, `SUPPORTED`, `NEEDS_REVIEW`, `APPROVED`, `REJECTED`, `STALE`), `explanation`, `reviewer`, `reviewed_at`, `review_note`.

## Construction

- **Quantitative claim (`claimFromStatistic`)**: created for each approved statistic with `claim_key = stat:<statistic_id>`, `citation_no` from the article link, evidence class `FACT_VERIFIED`, status `SUPPORTED` when the statistic is `APPROVED_FOR_PUBLICATION` elsewhere `NEEDS_REVIEW`, provenance preserving statistic/source/publisher/metric definition/population/geography/sample size/methodology/observation dates/publication date/statistic approval metadata. Its `source_url` is the original statistic source URL.
- **Qualitative claim (`claimFromRequiredClaim`)**: created for each brief `required_claims` entry. With no resolvable evidence it stays `MISSING` / `EVIDENCE_REQUIRED` with an explicit explanation. Resolved evidence maps to:
  - `FACT_VERIFIED` only when the evidence record is `FACT_VERIFIED` and verification result is `pass`/`partial`;
  - `PROVIDER_METRIC` only when evidence class is `PROVIDER_METRIC` and complete provider provenance exists (`provider`, `metric_definition`, `extracted_at`, `source_property` or `property`);
  - `OPERATOR_ESTIMATE` labeled as an estimate, never a verified fact;
  - `MODEL_INFERENCE` left unresolved and unable to be approved;
  - missing/unverified evidence stays unresolved.

## Approval rules (`assertClaimApprovable` / `claims.review`)

Review decisions: `approve`, `reject`, `request_evidence`.

- `approve`/`reject` require `claim:review` (reviewer); `request_evidence` requires `claim:request_evidence` (operator).
- Rejection requires a note ≥4 characters; requesting evidence requires a note.
- Quantitative claims require an existing statistic with status `VERIFIED` or `APPROVED_FOR_PUBLICATION`, factual evidence class (`FACT_VERIFIED`/`PROVIDER_METRIC`), preserved original `source_url`, and complete provider provenance when applicable. Quantitative claims cannot use ad-hoc evidence supplied at review time.
- `FACT_VERIFIED` qualitative claims require a real evidence record with `evidence_class = FACT_VERIFIED` and `verification_result ∈ {pass, partial}`, an exact excerpt and a source URL.
- `PROVIDER_METRIC` claims require complete provider provenance, exact excerpt and source URL; an evidence record, when linked, must also be `PROVIDER_METRIC`.
- `OPERATOR_ESTIMATE` claims require a non-empty explanation (stored explanation or review note).
- `MISSING` and `MODEL_INFERENCE` claims can never transition to `APPROVED`; the service refuses with a conflict, and database CHECK constraints independently reject `APPROVED` with those evidence classes.
- Claim transitions are version-bound: a claim belonging to a historical article version cannot be reviewed and the review call returns conflict.

## Evidence-class invariants

- `MODEL_INFERENCE` and `MISSING` never become `FACT_VERIFIED` or `APPROVED`.
- Provider metrics require provider identity, metric definition, extraction time and source/property provenance at both claim creation (when supplied by brief) and review approval.
- Estimates stay labeled `OPERATOR_ESTIMATE` and require an explicit explanation.
- The model inference claim never counts as factual support.

## Validation coupling

`editorial-validator/1.0.0` cross-checks the current version claim map against linked statistics, sources and evidence records: mandatory claims must be approved with valid evidence, quantitative claims must match linked approved statistics and citation numbers, claim source URLs must match statistic sources, and claim map hashes bind approvals to exact claim statuses. Any later claim change alters `claim_map_hash` and invalidates prior validation/approval snapshots at publish time.
