// Composition root. Multi-tenant by construction: every service instance is
// bound to one tenant via a scoped async store; cross-tenant access is refused
// at the store/RLS layer. Storage is PostgreSQL when AUTOPILOT_DATABASE_URL is
// configured; otherwise the in-memory test adapter is used (never durable).
// Inject fetch/provider/sender for tests. Defaults are production-shaped but
// fail-closed (extraction, outreach sending and the BRIGHT AI integration all
// require explicit configuration).
import { loadConfig } from './core/config.mjs';
import { scopedStore } from './core/store.mjs';
import { createMemoryAdapter } from './core/db/memory-adapter.mjs';
import { createPostgresAdapter } from './core/db/postgres-adapter.mjs';
import { createOutboxService } from './core/outbox.mjs';
import { err } from './core/errors.mjs';
import { isSlug } from './core/schema.mjs';
import {
  generateApiKey, hashApiKey, validateActorInput,
} from './core/rbac.mjs';
import { createRepositories } from './research/repositories.mjs';
import { createFetcher } from './research/fetcher.mjs';
import { createDiscoveryService } from './research/discovery.mjs';
import { createExtractionService, createAiProvider } from './research/extraction.mjs';
import { createVerificationService } from './research/verification.mjs';
import { createArticleService } from './research/articles.mjs';
import { createJobService } from './research/jobs.mjs';
import { createRefreshService } from './research/refresh.mjs';
import { createOpportunityService } from './modules/opportunities.mjs';
import { createOutreachService } from './modules/outreach.mjs';
import { createMonitoringService } from './modules/monitoring.mjs';
import { createBrightAiClient } from './modules/brightai-client.mjs';
import { createJobHandlers } from './worker/handlers.mjs';
import { createReadiness } from './worker/readiness.mjs';
import { createPhase06Services } from './discovery/phase06.mjs';
import { createBriefService } from './content/briefs.mjs';
import { createClaimService } from './content/claims.mjs';
import { createValidationService } from './content/validation.mjs';
import { createApprovalService } from './content/approval.mjs';
import { createContentGenerationService } from './content/generation.mjs';
import { resolveSender } from './outreach/providers/index.mjs';
import { verifySignedPayload } from './outreach/crypto.mjs';
import { verifyWebhookSignature } from './outreach/webhooks.mjs';

function defaultAdapter(config, now) {
  if (config.databaseUrl) {
    return createPostgresAdapter({
      connectionString: config.databaseUrl,
      now,
      poolConfig: {
        max: config.dbPoolMax,
        idleTimeoutMillis: config.dbIdleTimeoutMs,
        connectionTimeoutMillis: config.dbConnectionTimeoutMs,
        statementTimeoutMs: config.dbStatementTimeoutMs,
      },
    });
  }
  return createMemoryAdapter({ now });
}

export function createPlatform({
  config = loadConfig(), fetchImpl, requestImpl, resolveHost, provider, sender,
  discoveryProviders = {},
  allowTestFetchAdapter = false,
  adapter = null, now = () => new Date(),
} = {}) {
  const fetcher = createFetcher({
    config, fetchImpl, requestImpl, resolveHost, allowTestFetchAdapter,
  });
  const brightAi = createBrightAiClient({ config, fetchImpl });
  const db = adapter || defaultAdapter(config, now);
  const senderResolution = resolveSender({ config, injected: sender });

  const platform = {
    config, fetcher, brightAi,
    adapter: db,
    storageKind: db.kind,
    createTenant, listTenants, listActiveTenants, tenant, createActor, listActors,
    issueApiKey, revokeApiKey, authenticateApiKey, close,
    outreachSenderEnabled: () => Boolean(senderResolution.enabled),
    outreachSenderStatus: () => senderResolution,
    handleOutreachUnsubscribe, handleOutreachWebhook,
  };
  const readiness = createReadiness({ platform, config, now });
  platform.readiness = () => readiness.snapshot();
  platform.metrics = () => readiness.metrics();

  function buildTenantContext(tenantId, tenantRow, scoped) {
    const audit = (entityType, entityId, action, actor, result, details = {}) =>
      scoped.insert('audit_logs', {
        entity_type: entityType, entity_id: String(entityId), action, actor, result, details,
      });
    const repos = createRepositories(scoped);
    // P08 preflight hardening: every multi-write service operation runs inside
    // one tenant-scoped transaction. The tx branch rebuilds a full tenant
    // context bound to the transaction adapter, so service boundaries are
    // atomic even when called directly without an HTTP route transaction.
    const transaction = (fn) => scoped.transaction(async (txScoped) => {
      const txCtx = buildTenantContext(tenantId, tenantRow, txScoped);
      return fn(txCtx);
    });
    const outbox = createOutboxService({
      store: scoped,
      now,
      retry: {
        baseMs: config.jobRetryBaseMs ?? 1000,
        maxMs: config.jobRetryMaxMs ?? 3_600_000,
        jitter: config.jobRetryJitter ?? 0.2,
      },
    });
    const discovery = createDiscoveryService({ repos, fetcher });
    const extraction = createExtractionService({
      repos, config, provider: provider ?? createAiProvider({ config, fetchImpl }),
    });
    const verification = createVerificationService({ repos, fetcher });
    const articles = createArticleService({
      repos, config, now, audit, transaction, txService: (c) => c.articles,
    });
    const briefs = createBriefService({
      store: scoped, repos, config, now, log: audit, transaction, txService: (c) => c.briefs,
    });
    const claims = createClaimService({
      store: scoped, repos, now, log: audit, transaction, txService: (c) => c.claims,
    });
    const validation = createValidationService({
      store: scoped, repos, config, now, log: audit, transaction, txService: (c) => c.validation,
    });
    const approvals = createApprovalService({
      store: scoped, repos, now, log: audit, transaction, txService: (c) => c.approvals,
    });
    const generation = createContentGenerationService({
      store: scoped, repos, config, now, log: audit, claimService: claims,
      transaction, txService: (c) => c.generation,
    });
    const jobs = createJobService({ repos, config, now });
    const refresh = createRefreshService({ repos, fetcher, verification });
    const opportunities = createOpportunityService({ store: scoped, audit });
    const outreach = createOutreachService({
      store: scoped, config, audit, sender, senderResolution, opportunities, outbox, now,
      transaction, txService: (c) => c.outreach,
    });
    const monitoring = createMonitoringService({
      store: scoped, fetcher, audit,
      onVerified: async (result) => {
        // P09: a verified live check promotes a matching reported placement and
        // records the relationship timeline event (earned only after verification).
        try {
          await outreach.recordBacklinkVerified(result);
        } catch {
          // Relationship enrichment must never break the backlink check itself.
        }
      },
    });
    const phase06 = createPhase06Services({ store: scoped, repos, audit, fetcher, providerAdapters: discoveryProviders, maxCsvBytes: config.analyticsCsvMaxBytes, now });

    const jobHandlers = createJobHandlers({
      discovery, extraction, verification, articles, refresh, monitoring, repos,
      ...phase06,
    });

    async function health() {
      const statGroups = await scoped.countGroups('research_statistics', { columns: ['verification_status'] });
      const statCount = (s) => statGroups
        .filter((g) => g.verification_status === s)
        .reduce((sum, g) => sum + g.count, 0);
      const oppGroups = await scoped.countGroups('opportunities', { columns: ['status'] });
      const oppCount = (s) => oppGroups
        .filter((g) => g.status === s)
        .reduce((sum, g) => sum + g.count, 0);
      return {
        status: 'ok', tenant_id: tenantId,
        storage_adapter: db.kind,
        extraction_enabled: extraction.isEnabled(),
        outreach_sending_configured: outreach.sendingConfigured(),
        bright_ai_integration_enabled: brightAi.isEnabled(),
        sources: await scoped.count('research_sources'),
        statistics: {
          approved: statCount('APPROVED_FOR_PUBLICATION'), verified: statCount('VERIFIED'),
          needs_human_review: statCount('NEEDS_HUMAN_REVIEW'), rejected: statCount('REJECTED'),
        },
        articles_published: await scoped.count('research_articles', {
          where: [['publication_status', 'eq', 'published']],
        }),
        opportunities: {
          total: oppGroups.reduce((sum, g) => sum + g.count, 0),
          approved: oppCount('approved'),
          won: oppCount('won'),
        },
        backlinks: await monitoring.summary(),
      };
    }

    const ctx = {
      tenant: tenantRow, store: scoped, repos, discovery, extraction, verification,
      articles, briefs, claims, validation, approvals, generation,
      jobs, refresh, opportunities, outreach, monitoring, outbox,
      ...phase06,
      jobHandlers, health, audit, fetcher, brightAi, platform,
      transaction,
    };
    return ctx;
  }

  async function createTenant({ name, slug }) {
    if (!name?.trim()) throw err.validation('tenant name is required');
    if (!isSlug(slug || '')) throw err.validation('tenant slug must be lowercase kebab-case');
    return db.insert('tenants', { name: name.trim(), slug, status: 'active' });
  }

  async function listTenants() {
    return db.select('tenants', { orderBy: [['created_at', 'asc']] });
  }

  async function listActiveTenants() {
    return (await listTenants()).filter((tenant) => tenant.status === 'active');
  }

  async function tenant(tenantId) {
    const row = await db.get('tenants', tenantId);
    if (!row) throw err.notFound('tenant');
    return buildTenantContext(tenantId, row, scopedStore(db, tenantId));
  }

  // ---- RBAC provisioning (platform-admin guarded at the API layer) ----
  async function createActor(tenantId, { name, role }) {
    const tenantRow = await db.get('tenants', tenantId);
    if (!tenantRow) throw err.notFound('tenant');
    const clean = validateActorInput({ name, role });
    return scopedStore(db, tenantId).insert('tenant_actors', {
      name: clean.name, role: clean.role, status: 'active',
    });
  }

  async function listActors(tenantId) {
    const tenantRow = await db.get('tenants', tenantId);
    if (!tenantRow) throw err.notFound('tenant');
    return scopedStore(db, tenantId).select('tenant_actors', { orderBy: [['created_at', 'asc']] });
  }

  async function issueApiKey(tenantId, actorId, { label = '' } = {}) {
    const scoped = scopedStore(db, tenantId);
    const actor = await scoped.get('tenant_actors', actorId);
    if (!actor) throw err.notFound('actor');
    const { key, hash, hint } = generateApiKey();
    const row = await scoped.insert('actor_api_keys', {
      actor_id: actorId, label: String(label ?? '').slice(0, 200),
      key_hash: hash, key_hint: hint, status: 'active',
      revoked_at: null, last_used_at: null,
    });
    // Raw key is returned once and never stored or logged.
    return {
      key, key_id: row.id, actor_id: actorId, tenant_id: tenantId,
      key_hint: hint, label: row.label,
    };
  }

  async function revokeApiKey(tenantId, actorId, keyId) {
    const scoped = scopedStore(db, tenantId);
    const key = await scoped.get('actor_api_keys', keyId);
    if (!key || key.actor_id !== actorId) throw err.notFound('api key');
    return scoped.update('actor_api_keys', keyId, {
      status: 'revoked', revoked_at: new Date().toISOString(),
    });
  }

  async function authenticateApiKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return null;
    const row = await db.authenticateApiKey(hashApiKey(rawKey));
    if (!row) return null;
    if (row.key_status !== 'active' || row.actor_status !== 'active') return null;
    return {
      actor_id: row.actor_id, tenant_id: row.tenant_id,
      actor_name: row.actor_name, role: row.role,
      key_id: row.key_id, key_hint: row.key_hint,
    };
  }

  async function handleOutreachUnsubscribe(token) {
    if (!config.outreachUnsubscribeSecret) {
      throw err.disabled('AUTOPILOT_OUTREACH_UNSUBSCRIBE_SECRET is not configured');
    }
    const payload = verifySignedPayload(token, config.outreachUnsubscribeSecret);
    if (payload?.typ !== 'outreach_unsubscribe' || !payload.tenant_id) {
      throw err.validation('unsubscribe token is invalid');
    }
    const tenantRow = await db.get('tenants', payload.tenant_id);
    if (!tenantRow || tenantRow.status !== 'active') throw err.notFound('tenant');
    const ctx = await tenant(payload.tenant_id);
    return ctx.outreach.processUnsubscribeToken(token);
  }

  async function handleOutreachWebhook({
    provider, payload, signature, rawBody = null,
  } = {}) {
    if (!config.outreachWebhookSecret) {
      throw err.disabled('AUTOPILOT_OUTREACH_WEBHOOK_SECRET is not configured');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !payload.tenant_id) {
      throw err.validation('webhook payload must include tenant_id');
    }
    verifyWebhookSignature({
      payload, rawBody, signature, secret: config.outreachWebhookSecret,
    });
    const tenantRow = await db.get('tenants', payload.tenant_id);
    if (!tenantRow || tenantRow.status !== 'active') throw err.notFound('tenant');
    const ctx = await tenant(payload.tenant_id);
    return ctx.outreach.handleWebhook({ provider, payload, signature, rawBody });
  }

  async function close() { await db.close(); }

  return platform;
}
