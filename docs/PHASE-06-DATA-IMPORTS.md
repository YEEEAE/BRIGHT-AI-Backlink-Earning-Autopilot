# PHASE 06 — Analytics Data Imports

## Supported input

`POST /api/analytics/preview` validates a CSV without writing. `POST /api/analytics/import` stages a batch and queues the existing worker. Both require tenant actor authentication and `analytics:import`. GSC, GA4 and Bing are separate provider values. This phase does not connect OAuth or provider APIs.

The parser supports UTF-8 (including BOM), quoted commas, escaped quotes, Arabic text, explicit header mapping, provider-specific column allowlists, valid ISO dates, date-window checks, numeric validation and duplicate-row detection. Preview reports input, accepted, rejected and duplicate counts plus row-numbered reasons. Empty/unsupported schemas fail explicitly.

Invalid rows are never silently dropped. A batch with rejected rows is refused unless the caller explicitly repeats the import with `accept_valid_rows: true` after reviewing the preview. The batch stores accepted metrics and the rejected-row error report, then ends `partial`; an all-valid batch ends `completed`. Worker retries are idempotent per batch/metric/date/dimensions.

## Schema and grain

`analytics_import_batches` records provider, property, date range, extraction time, SHA-256 file hash, actor, counts, status, normalized accepted rows and error report. `analytics_metrics` stores metric name/value/unit, dimensions, reporting date, provider, property, batch and provenance reference. Provider stays part of each row; no cross-provider sum is produced.

Supported GSC columns: clicks, impressions, CTR, position, query, page, country, device and date. GA4: sessions, users, engaged sessions, engagement rate, conversions, landing page, source/medium and date. Bing has its own accepted header list (including `average_position`) and mapping; it is not assumed to mirror GSC. Unsupported provider fields fail validation. Exports must be from authorized read-only access and retain their property and date window.

## Operational limits

The import API currently accepts a CSV text payload; production upload-size limits should be enforced at the API boundary before enabling large exports. Date and field validation are applied before persistence. Data values remain reported provider metrics, not independently verified site-wide totals. Missing metrics are absent, never zero-filled. No real analytics account was queried.
