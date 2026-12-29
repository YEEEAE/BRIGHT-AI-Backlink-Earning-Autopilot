// Job handler registry (P05-03). Handlers validate their payload schema and
// run inside the worker's tenant-scoped transaction context, so a handler can
// never cross tenant boundaries and a lost lease rolls all of its writes back.
// Handlers contain no external network side effects except the SSRF-hardened
// read-only fetcher used by research services.
import { validateJobPayload } from './payload-schemas.mjs';
import { PermanentJobError } from '../core/job-errors.mjs';

function guarded(jobType, fn) {
  return async (payload, job) => {
    const clean = validateJobPayload(jobType, payload);
    return fn(clean, job);
  };
}

export function createJobHandlers(services) {
  const {
    discovery, extraction, verification, articles, refresh, monitoring, repos,
    sources, analytics, candidates, providers,
  } = services;
  const actorOf = (payload, fallback = 'job') => payload.actor || fallback;

  return {
    discover: guarded('discover', async (p) => discovery.registerSource(p.source, actorOf(p))),

    ingest: guarded('ingest', async (p) => discovery.ingestSource(p.source_id, {
      topicId: p.topic_id, actor: actorOf(p),
    })),

    extract: guarded('extract', async (p) => extraction.extractFromSource(p.source_id, {
      topicId: p.topic_id, actor: actorOf(p), sourceText: p.source_text,
    })),

    verify: guarded('verify', async (p) => {
      const statistic = await repos.statistics.byId(p.statistic_id);
      if (!statistic) throw new PermanentJobError(`statistic ${p.statistic_id} not found`, { code: 'NOT_FOUND', category: 'resource_missing' });
      // Re-running verification on an already-terminal record is a successful
      // no-op (idempotent retry), never a conflict loop.
      if (['VERIFIED', 'APPROVED_FOR_PUBLICATION', 'REJECTED', 'STALE', 'SOURCE_UNAVAILABLE']
        .includes(statistic.verification_status)) {
        return { skipped: true, verification_status: statistic.verification_status };
      }
      return verification.verifyStatistic(p.statistic_id, { actor: actorOf(p) });
    }),

    generate_article: guarded('generate_article', async (p) => articles.generateArticle(p.topic_id, {
      actor: actorOf(p), slug: p.slug || null,
    })),

    // Article-level refresh semantics are not defined yet. Do not turn a job
    // for one article into another batch of monthly jobs; preserve it as an
    // explicit terminal error until the intended operation is implemented.
    monthly_refresh: guarded('monthly_refresh', async (p) => {
      throw new PermanentJobError(
        `monthly refresh is not implemented for article ${p.article_id || 'unknown'}`,
        { code: 'MONTHLY_REFRESH_UNIMPLEMENTED', category: 'unsupported_operation' },
      );
    }),

    source_revalidate: guarded('source_revalidate', async (p) => {
      // Revalidation fetches the source again (read-only) with the hardened
      // fetcher and is safe to retry.
      return refresh.revalidateSource(p.source_id, { actor: actorOf(p, 'refresh') });
    }),

    backlink_check: guarded('backlink_check', async (p) => monitoring.check(p.backlink_id, {
      actor: actorOf(p),
    })),

    trusted_source_revalidate: guarded('trusted_source_revalidate', async (p) => sources.revalidate(p.source_id, actorOf(p, 'source-revalidation'))),
    analytics_import: guarded('analytics_import', async (p) => analytics.processImport(p.batch_id, actorOf(p, 'analytics-import'))),
    candidate_normalize: guarded('candidate_normalize', async (p) => candidates.normalize(p.candidate_id, actorOf(p, 'candidate-normalization'))),
    provider_query: guarded('provider_query', async (p) => {
      const actor = actorOf(p, 'provider-query');
      const observations = await providers.query(p.provider_id, p.request, actor);
      const results = [];
      for (const observation of observations) results.push(await candidates.create(observation, actor, observation.evidence || null));
      return { observations: observations.length, candidates: results.length };
    }),
  };
}
