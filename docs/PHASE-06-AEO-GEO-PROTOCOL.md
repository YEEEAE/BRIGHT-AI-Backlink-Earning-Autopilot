# PHASE 06 — AEO/GEO Observation Protocol

## Capture

Record one observation per exact prompt/run, with engine, query, country, language, locale, UTC capture timestamp, access mode, result state, brand/product mention, cited URL/domain, optional excerpt, method/version and actor. Use `manual`, `anonymous`, `authenticated` or `api` as access mode. Preserve engine/version and country/language consistency for later comparisons.

States are `mentioned`, `cited`, `cited_product_page`, `not_mentioned`, `unavailable`, and `not_measured`. `cited` requires an actual cited URL; a brand mention alone is not a citation. `unavailable` represents access failure, not absence. Attach exact excerpt and source URL as evidence when available. Capture excerpts minimally and avoid private or authenticated content without authorization.

## Interpretation

The API can filter by engine, query via record inspection, country, language, product, result status and date range. Do not aggregate a single prompt into a market-wide visibility claim. Any trend report must state prompt set, repetitions, access state, period and denominator; separate mention rate from citation rate. AEO observation data is operator supplied in this phase; no engine was queried by the implementation.

## Safety and evidence

Do not automate around login, rate limits or bot controls. Do not claim a citation because a URL is indexed or because a model generated an uncited mention. Evidence integrity binds the stored record but does not independently prove the captured answer is authentic. Review the original source capture before using an observation externally.
