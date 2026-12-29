# PHASE 06 — Discovery Providers and Candidates

## Registry and adapter boundary

`GET/POST /api/discovery-providers` lists or registers a tenant provider. New providers default to disabled. `POST /api/discovery-providers/:id/enable|disable` changes state with audit history. `POST /api/discovery-providers/:id/query` requires an idempotency key and an enabled provider. A provider adapter is injected in application composition; no credentials or outbound integrations are included here. Missing adapter, disabled provider, timeout and invalid result shape fail closed.

The registry records provider ID/name, capabilities, configuration schema, authentication mode, rate-limit declaration, timeout, status, health-check specification, discovery methods, normalizer and error-classifier identifiers. At present, only timeout and result shape are enforced by the adapter wrapper. Provider-specific health checks and quota enforcement are not implemented; external providers must remain disabled until that gap is closed.

## Candidate lifecycle

Candidate types: `brand_mention`, `unlinked_mention`, `broken_link`, `resource_page`, `editorial_publication`, `research_reference`. Candidate records retain canonical source/target, provider/method, discovery timestamp, observation hash, confidence class, metadata and review state. Canonical HTTPS URLs strip fragments and common tracking parameters. Dedupe uses normalized source domain, type, target and observation hash.

Candidate creation does not create an outreach opportunity or send a message. Approval requires linked evidence and a reviewer identity; rejected/disqualified outcomes require a reason. Discovery records can represent a lead for research but do not establish that a link is earned or that a broken link has a suitable replacement.

## Current coverage and limits

Manual candidate entry is available. The only other built-in provider is a disabled synthetic contract fixture. No public web scraping, paid API, automatic search, outreach or publishing runs. Candidate evidence may be an operator note and must be labeled accordingly. The provider `rate_limit` field is declarative only in this revision.
