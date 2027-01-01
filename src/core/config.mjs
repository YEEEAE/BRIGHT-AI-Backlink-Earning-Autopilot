// Central configuration. Everything dangerous is off by default.
// No secrets live in code; tokens/keys come from env only. This product is
// standalone: integration with BRIGHT AI (or any host) is via a configurable
// API base URL + key, disabled until both are set.
function parseJson(value, fallback) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function loadConfig(env = process.env) {
  return {
    // Tenant/site identity used in generated research articles + SEO.
    brandName: env.AUTOPILOT_BRAND_NAME || 'Research Publisher',
    siteOrigin: env.AUTOPILOT_SITE_ORIGIN || 'https://example.com',
    // [{keywords:[...], label, path}] contextual internal links per tenant.
    internalLinks: parseJson(env.AUTOPILOT_INTERNAL_LINKS_JSON, []),
    // AI extraction: disabled until owner approves a model AND sets both flags.
    extractionEnabled: env.AUTOPILOT_EXTRACTION_ENABLED === 'true',
    extractionModelApproved: env.AUTOPILOT_EXTRACTION_MODEL_APPROVED === 'true',
    aiApiKey: env.AUTOPILOT_AI_API_KEY || null,
    aiModel: env.AUTOPILOT_AI_MODEL || null,
    aiBaseUrl: env.AUTOPILOT_AI_BASE_URL || 'https://api.openai.com/v1',
    // BRIGHT AI integration API (independent, secure, configurable).
    brightAiBaseUrl: env.BRIGHT_AI_API_BASE_URL || null,
    brightAiApiKey: env.BRIGHT_AI_API_KEY || null,
    brightAiTimeoutMs: Number(env.BRIGHT_AI_API_TIMEOUT_MS || 15000),
    // External publication through the outbox worker stays disabled until the
    // dedicated integration phase is approved, even when credentials exist.
    brightAiPublishEnabled: env.AUTOPILOT_BRIGHTAI_PUBLISH_ENABLED === 'true',
    // Outreach sending: requires an injected sender adapter AND this flag AND
    // per-message human approval. No adapter ships enabled.
    outreachSendingEnabled: env.AUTOPILOT_OUTREACH_SENDING_ENABLED === 'true',
    // P09 contact privacy: application-layer AES-256-GCM key (32-byte
    // base64/base64url/hex), optional previous keys for rotation, and an
    // independent HMAC key for normalized lookup hashes. Missing keys make
    // email storage and sending fail closed.
    contactEncryptionKey: env.AUTOPILOT_CONTACT_ENCRYPTION_KEY || null,
    contactEncryptionPreviousKeys: String(env.AUTOPILOT_CONTACT_ENCRYPTION_PREVIOUS_KEYS || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    contactHashKey: env.AUTOPILOT_CONTACT_HASH_KEY || null,
    // Signed unsubscribe tokens and provider webhook signatures.
    outreachUnsubscribeSecret: env.AUTOPILOT_OUTREACH_UNSUBSCRIBE_SECRET || null,
    outreachWebhookSecret: env.AUTOPILOT_OUTREACH_WEBHOOK_SECRET || null,
    // Provider selection: no real provider ships. 'fake' is only accepted when
    // a test sender was explicitly injected by the composition root.
    outreachProvider: env.AUTOPILOT_OUTREACH_PROVIDER || null,
    // Conservative delivery limits (all enforced at queue and worker time).
    outreachTenantDailyLimit: Math.max(0, Number(env.AUTOPILOT_OUTREACH_DAILY_TENANT_LIMIT || 20)),
    outreachCampaignDailyLimit: Math.max(0, Number(env.AUTOPILOT_OUTREACH_DAILY_CAMPAIGN_LIMIT || 10)),
    outreachDomainCooldownHours: Math.max(0, Number(env.AUTOPILOT_OUTREACH_DOMAIN_COOLDOWN_HOURS || 24)),
    outreachFollowUpEnabled: env.AUTOPILOT_OUTREACH_FOLLOWUP_ENABLED === 'true',
    outreachSelfApprovalAllowed: env.AUTOPILOT_OUTREACH_SELF_APPROVAL_ALLOWED === 'true',
    // Platform-admin token: only guards tenant/actor/key provisioning routes.
    // Tenant resources require a tenant-bound actor API key (RBAC).
    operatorToken: env.AUTOPILOT_OPERATOR_TOKEN || null,
    // PostgreSQL (application role: non-owner, NOBYPASSRLS, RLS enforced).
    // When unset the in-memory test adapter is used (not durable).
    databaseUrl: env.AUTOPILOT_DATABASE_URL || null,
    dbPoolMax: Number(env.AUTOPILOT_DB_POOL_MAX || 10),
    dbIdleTimeoutMs: Number(env.AUTOPILOT_DB_IDLE_TIMEOUT_MS || 30000),
    dbConnectionTimeoutMs: Number(env.AUTOPILOT_DB_CONNECTION_TIMEOUT_MS || 5000),
    dbStatementTimeoutMs: Number(env.AUTOPILOT_DB_STATEMENT_TIMEOUT_MS || 15000),
    analyticsCsvMaxBytes: Number(env.AUTOPILOT_ANALYTICS_CSV_MAX_BYTES || 2 * 1024 * 1024),
    fetchTimeoutMs: Number(env.AUTOPILOT_FETCH_TIMEOUT_MS || 10000),
    fetchMaxBytes: Number(env.AUTOPILOT_FETCH_MAX_BYTES || 2 * 1024 * 1024),
    fetchMaxRedirects: 5,
    rateLimitPerMinute: Number(env.AUTOPILOT_RATE_LIMIT_PER_MINUTE || 120),
    rateLimitActorPerMinute: Number(env.AUTOPILOT_RATE_LIMIT_ACTOR_PER_MINUTE || 300),
    rateLimitTenantPerMinute: Number(env.AUTOPILOT_RATE_LIMIT_TENANT_PER_MINUTE || 600),
    // Trusted reverse-proxy IPs/CIDRs (comma separated). Empty by default:
    // X-Forwarded-For is then ignored and the socket remoteAddress is used.
    trustedProxies: String(env.AUTOPILOT_TRUSTED_PROXIES || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    jobMaxAttempts: Number(env.AUTOPILOT_JOB_MAX_ATTEMPTS || 5),
    jobLeaseMs: Number(env.AUTOPILOT_JOB_LEASE_MS || 60_000),
    jobRetryBaseMs: Number(env.AUTOPILOT_JOB_RETRY_BASE_MS || 1000),
    jobRetryMaxMs: Number(env.AUTOPILOT_JOB_RETRY_MAX_MS || 3_600_000),
    jobRetryJitter: Number(env.AUTOPILOT_JOB_RETRY_JITTER || 0.2),
    // Background worker (P05-01/P05-02/P05-06).
    workerId: env.AUTOPILOT_WORKER_ID || null,
    workerConcurrency: Math.max(1, Number(env.AUTOPILOT_WORKER_CONCURRENCY || 2)),
    workerOutboxConcurrency: Math.max(1, Number(env.AUTOPILOT_WORKER_OUTBOX_CONCURRENCY || 1)),
    workerPollMs: Math.max(10, Number(env.AUTOPILOT_WORKER_POLL_MS || 1000)),
    workerHeartbeatMs: Math.max(100, Number(env.AUTOPILOT_WORKER_HEARTBEAT_MS || 10_000)),
    workerShutdownTimeoutMs: Math.max(100, Number(env.AUTOPILOT_WORKER_SHUTDOWN_TIMEOUT_MS || 15_000)),
    workerStaleAfterMs: Math.max(1000, Number(env.AUTOPILOT_WORKER_STALE_AFTER_MS || 60_000)),
    workerCriticalErrorThreshold: Math.max(1, Number(env.AUTOPILOT_WORKER_CRITICAL_ERROR_THRESHOLD || 5)),
    // Scheduler (P05-05): UTC periods, configurable intervals.
    schedulerEnabled: env.AUTOPILOT_SCHEDULER_ENABLED !== 'false',
    schedulerIntervalMs: Math.max(1000, Number(env.AUTOPILOT_SCHEDULER_INTERVAL_MS || 60_000)),
    schedulerSourceRevalidateDays: Math.max(1, Number(env.AUTOPILOT_SCHEDULER_REVALIDATE_DAYS || 30)),
    port: Number(env.PORT || 8787),
  };
}
