// Composition root. Multi-tenant by construction: every service instance is
// bound to one tenant via a scoped store; cross-tenant access is refused in
// the store layer. Inject fetch/provider/sender for tests. Defaults are
// production-shaped but fail-closed (extraction, outreach sending and the
// BRIGHT AI integration all require explicit configuration).
import { loadConfig } from './core/config.mjs';
import { Store, scopedStore } from './core/store.mjs';
import { err } from './core/errors.mjs';
import { isSlug } from './core/schema.mjs';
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

export function createPlatform({
  config = loadConfig(), fetchImpl, requestImpl, resolveHost, provider, sender, store = new Store(),
} = {}) {
  const fetcher = createFetcher({ config, fetchImpl, requestImpl, resolveHost });
  const brightAi = createBrightAiClient({ config, fetchImpl });

  function createTenant({ name, slug }) {
    if (!name?.trim()) throw err.validation('tenant name is required');
    if (!isSlug(slug || '')) throw err.validation('tenant slug must be lowercase kebab-case');
    return store.insert('tenants', { name: name.trim(), slug, status: 'active' });
  }

  function tenant(tenantId) {
    const row = store.get('tenants', tenantId);
    if (!row) throw err.notFound('tenant');
    const scoped = scopedStore(store, tenantId);
    const audit = (entityType, entityId, action, actor, result, details = {}) =>
      scoped.insert('audit_logs', {
        entity_type: entityType, entity_id: String(entityId), action, actor, result, details,
      });
    const repos = createRepositories(scoped);
    const discovery = createDiscoveryService({ repos, fetcher });
    const extraction = createExtractionService({
      repos, config, provider: provider ?? createAiProvider({ config, fetchImpl }),
    });
    const verification = createVerificationService({ repos, fetcher });
    const articles = createArticleService({ repos, config });
    const jobs = createJobService({ repos, config });
    const refresh = createRefreshService({ repos, fetcher, jobs, verification });
    const opportunities = createOpportunityService({ store: scoped, audit });
    const outreach = createOutreachService({ store: scoped, config, audit, sender, opportunities });
    const monitoring = createMonitoringService({ store: scoped, fetcher, audit });

    const jobHandlers = {
      discover: async (p) => discovery.registerSource(p.source, p.actor || 'job'),
      ingest: async (p) => discovery.ingestSource(p.source_id, { topicId: p.topic_id, actor: p.actor || 'job' }),
      extract: async (p) => extraction.extractFromSource(p.source_id,
        { topicId: p.topic_id, actor: p.actor || 'job', sourceText: p.source_text }),
      verify: async (p) => verification.verifyStatistic(p.statistic_id, { actor: p.actor || 'job' }),
      generate_article: async (p) => articles.generateArticle(p.topic_id, { actor: p.actor || 'job' }),
      monthly_refresh: async (p) => refresh.scheduleMonthlyRefresh({ actor: p.actor || 'job' }),
      source_revalidate: async (p) => refresh.revalidateSource(p.source_id, { actor: p.actor || 'refresh' }),
      backlink_check: async (p) => monitoring.check(p.backlink_id, { actor: p.actor || 'job' }),
    };

    function health() {
      const stats = repos.statistics.list();
      const count = (s) => stats.filter((x) => x.verification_status === s).length;
      return {
        status: 'ok', tenant_id: tenantId,
        extraction_enabled: extraction.isEnabled(),
        outreach_sending_configured: outreach.sendingConfigured(),
        bright_ai_integration_enabled: brightAi.isEnabled(),
        sources: repos.sources.list().length,
        statistics: {
          approved: count('APPROVED_FOR_PUBLICATION'), verified: count('VERIFIED'),
          needs_human_review: count('NEEDS_HUMAN_REVIEW'), rejected: count('REJECTED'),
        },
        articles_published: repos.articles.list()
          .filter((a) => a.publication_status === 'published').length,
        opportunities: {
          total: opportunities.list().length,
          approved: opportunities.list({ status: 'approved' }).length,
          won: opportunities.list({ status: 'won' }).length,
        },
        backlinks: monitoring.summary(),
      };
    }

    return {
      tenant: row, store: scoped, repos, discovery, extraction, verification,
      articles, jobs, refresh, opportunities, outreach, monitoring,
      jobHandlers, health, audit, fetcher, brightAi, platform: null,
    };
  }

  return {
    config, store, fetcher, brightAi, createTenant, tenant,
    listTenants: () => store.all('tenants'),
  };
}
