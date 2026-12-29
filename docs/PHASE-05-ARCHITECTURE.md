# PHASE 05 — Worker, Scheduler and Outbox Architecture

## Runtime

The worker process hosts independent job-worker, outbox-dispatcher and optional scheduler loops. It requires durable PostgreSQL for normal operation. Each job is claimed atomically; the PostgreSQL adapter uses `FOR UPDATE SKIP LOCKED`. The worker runs handler writes and lease-fenced completion in one tenant transaction, renews the lease while the handler runs, and checks worker id, attempt number and lease expiry when completing or failing a job.

Retries use classified errors, bounded attempts, exponential backoff with jitter and dead-letter state. Tenant iteration filters active tenants. Heartbeats and bounded graceful shutdown are provided by each long-running loop.

## Scheduler

UTC period/day keys are deterministic across process timezone settings. Tenant-scoped idempotency keys and atomic insert-if-absent provide duplicate suppression across independent scheduler instances and restarts. Source revalidation remains scheduled.

Article-level monthly refresh is disabled. No article-specific refresh operation exists, and the prior handler incorrectly re-enqueued monthly work. Legacy `monthly_refresh` jobs now terminate with `MONTHLY_REFRESH_UNIMPLEMENTED`; they are never reported as successfully refreshed. A future implementation needs an article-specific operation and its own acceptance tests.

## Outbox and side effects

Enqueue remains transactional with the originating write. Claims use leases, stable idempotency keys and append-only history. All built-in external provider event types are hard-disabled during PHASE 05, even if credentials or the existing publish flag are set. Disabled events remain pending and are not claimed or sent.

## Rate limiting

Rate-limit counters are stored through the shared adapter, use hashed bucket identifiers and are safe across processes when PostgreSQL is configured. Forwarded client addresses are trusted only when the socket peer matches `AUTOPILOT_TRUSTED_PROXIES`. Cleanup is best-effort; enforcement remains atomic.

## Configuration

Worker, scheduler, retry, rate-limit and trusted-proxy settings are documented in `.env.example`. The monthly article-refresh setting was removed because that operation is disabled.

## Verification boundary

Unit and local PostgreSQL concurrency tests pass. GitHub Actions has not yet verified the changed workflow, so this architecture is not accepted as a closed phase or production release.
