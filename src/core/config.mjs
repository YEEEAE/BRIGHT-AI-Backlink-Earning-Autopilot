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
    // Outreach sending: requires an injected sender adapter AND this flag AND
    // per-message human approval. No adapter ships enabled.
    outreachSendingEnabled: env.AUTOPILOT_OUTREACH_SENDING_ENABLED === 'true',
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
    fetchTimeoutMs: Number(env.AUTOPILOT_FETCH_TIMEOUT_MS || 10000),
    fetchMaxBytes: Number(env.AUTOPILOT_FETCH_MAX_BYTES || 2 * 1024 * 1024),
    fetchMaxRedirects: 5,
    rateLimitPerMinute: Number(env.AUTOPILOT_RATE_LIMIT_PER_MINUTE || 120),
    jobMaxAttempts: Number(env.AUTOPILOT_JOB_MAX_ATTEMPTS || 5),
    jobLeaseMs: Number(env.AUTOPILOT_JOB_LEASE_MS || 60_000),
    port: Number(env.PORT || 8787),
  };
}
