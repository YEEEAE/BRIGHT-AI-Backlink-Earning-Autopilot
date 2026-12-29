# PHASE 07 — Opportunity Scoring Model V2

## Model version

`opportunity-score/2.0.0`. Weights and grade thresholds are versioned and provisional until calibrated against a real, reviewer-labeled dataset. No external provider is enabled by this model.

| Factor | Weight | Normalized value means |
|---|---:|---|
| `topical_relevance` | 20 | Stronger subject and audience fit scores higher |
| `publisher_trustworthiness` | 15 | Better supported publisher reliability scores higher |
| `real_audience` | 10 | Better evidence of a genuine relevant audience scores higher |
| `editorial_quality` | 10 | More credible editorial standards score higher |
| `placement_context` | 10 | More useful, natural and appropriate placement scores higher |
| `target_page_relevance` | 10 | Better destination fit scores higher |
| `contactability` | 5 | A verified editorial route scores higher |
| `acquisition_probability` | 10 | More realistic editorial acquisition scores higher |
| `spam_reputation_safety` | 10 | Greater safety scores higher; raw risk must be reverse-normalized |
| **Total** | **100** | |

Domain rating and authority indicators can affect only `publisher_trustworthiness`, whose full factor weight is 15. They cannot exceed that factor's contribution.

## Evidence and factor values

Every saved factor has raw and normalized values (null for missing), evidence class/reference, source or provider provenance, captured timestamp, freshness, explanation, calculated contribution and a missing reason. Normalized values are 0–100. `normalizeFactor(raw, {min,max,reverse})` clamps to explicit bounds; use `reverse:true` for raw risk where a larger raw value means less safety. The saved spam/reputation factor advertises `reverse_scored: true`; its normalized value always means safety, so higher is safer.

- `FACT_VERIFIED`: the score request must reference append-only evidence attached to that opportunity or its promoted candidate. Source URL and capture time must match that evidence. Verification details are retained.
- `PROVIDER_METRIC`: provider identity/class (`first_party` or `third_party`), metric definition, extraction time, evidence reference, and non-empty source/property provenance are required. GSC click metrics are rejected for publisher trust or audience factors.
- `OPERATOR_ESTIMATE`: must have raw/normalized value, timestamp and explanation. It may contribute provisionally and marks the result for human review.
- `MODEL_INFERENCE`: retained as a suggestion but is excluded from score and evidence coverage. It is never promoted to fact by the service.
- `MISSING`: value remains null and reduces coverage. A missing factor is not zero.

Freshness windows in V2 are 365 days for verified facts, 180 days for provider metrics and 90 days for operator estimates. Future-dated, incomplete, or older evidence is not admissible in coverage. These policy windows are versioned through the model version and require calibration/review before a later model changes them.

## Formula and grade gates

For admissible fresh factors `K`:

```text
known_weight = Σ(weight_i for i in K)
coverage = known_weight / 100
score = Σ(weight_i × normalized_i for i in K) / known_weight
factor_points_i = weight_i × normalized_i / 100
```

`score` is null when `known_weight=0`; factor points are null for unknown factors. API presentation rounds to the nearest integer while the stored score retains six decimal places. Coverage is stored separately.

| Result | Conditions |
|---|---|
| A | score ≥ 75 and coverage ≥ 0.80 |
| B | score ≥ 60 and coverage ≥ 0.70 |
| C | score ≥ 45 and coverage ≥ 0.60 |
| D | coverage ≥ 0.60 and score < 45 |
| INSUFFICIENT_DATA | coverage < 0.60, regardless of score |

If a score reaches a numeric threshold but misses that grade's coverage gate, it receives the highest lower eligible grade. Example: six 80/100 estimates cover 75% of the weight, so score is 80 and grade is B. All nine factors at 80 produce 100% coverage, score 80 and grade A. A 55% covered result remains `INSUFFICIENT_DATA` even if known factors are high.

## Hard vetoes

`PAID_LINK_MANIPULATION`, `MANDATORY_RECIPROCAL_EXCHANGE`, `PBN_OR_LINK_FARM`, `PROHIBITED_PUBLISHER`, `DECEPTIVE_OR_UNLAWFUL_PLACEMENT`, `NO_LEGITIMATE_EDITORIAL_PATH`, and `UNSUITABLE_AUDIENCE_OR_CONTEXT` are durable codes. A veto carries an explanation, evidence reference or explicit operator decision, authenticated actor and server timestamp. Any veto sets `VETOED`, blocks review eligibility and rejects the opportunity regardless of score. No model-only veto is generated.

## Limits

There is no reviewed calibration set, provider integration, or validated mapping from all raw real-world signals to normalized values yet. Operator judgment must remain labeled as an estimate. This model must not be used to infer publisher authority from GSC clicks or to claim market-wide audience size. A numerical score is an explainable decision aid, not evidence that a backlink was earned or that outreach succeeded.
