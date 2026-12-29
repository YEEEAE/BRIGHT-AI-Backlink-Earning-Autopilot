// Monthly refresh (spec §11): revalidate sources, flag changed/unavailable
// statistics, propose article updates. Never auto-publishes; canonicals stay.
import { fingerprint } from '../core/store.mjs';
import { numberAppearsInText } from './extraction.mjs';

export function createRefreshService({ repos, fetcher, jobs, verification }) {
  function scheduleMonthlyRefresh({ actor, period = new Date().toISOString().slice(0, 7) } = {}) {
    const enqueued = [];
    for (const article of repos.articles.list().filter((a) => a.publication_status === 'published')) {
      enqueued.push(jobs.enqueue('monthly_refresh', { article_id: article.id },
        { idempotencyKey: `monthly_refresh:${article.id}:${period}`, actor }).job);
    }
    for (const source of repos.sources.list()) {
      enqueued.push(jobs.enqueue('source_revalidate', { source_id: source.id },
        { idempotencyKey: `source_revalidate:${source.id}:${period}`, actor }).job);
    }
    return enqueued;
  }

  async function revalidateSource(sourceId, { actor = 'refresh' } = {}) {
    const source = repos.sources.byId(sourceId);
    if (!source) return { source_id: sourceId, outcome: 'missing' };
    const fetched = await fetcher.fetchText(source.source_url, {
      allowedDomains: repos.registry.enabledDomains(),
    });
    const statistics = repos.statistics.bySource(sourceId)
      .filter((s) => ['APPROVED_FOR_PUBLICATION', 'VERIFIED'].includes(s.verification_status));

    if (!fetched.ok) {
      // Keep the statistic, mark unavailable, request review — never delete.
      repos.sources.update(sourceId, { verification_status: 'unavailable', last_checked_at: new Date().toISOString() });
      const affected = [];
      for (const s of statistics) {
        verification.transition(s, 'SOURCE_UNAVAILABLE', actor, 'monthly refresh: source unavailable');
        affected.push(...repos.articles.articlesUsing(s.id).map((a) => a.id));
      }
      repos.log('source', sourceId, 'refresh', actor, 'unavailable', { affected_articles: affected });
      return { source_id: sourceId, outcome: 'unavailable', affected_articles: [...new Set(affected)] };
    }

    const newFingerprint = fingerprint(fetched.finalUrl, fetched.text);
    const changed = source.content_fingerprint && source.content_fingerprint !== newFingerprint;
    repos.sources.update(sourceId, {
      content_fingerprint: newFingerprint,
      verification_status: 'verified',
      last_checked_at: new Date().toISOString(),
    });
    const stale = [];
    const affected = new Set();
    for (const s of statistics) {
      if (!numberAppearsInText(s.metric_value, fetched.text)) {
        // Preserve previous value in revision history before flagging stale.
        verification.transition(s, 'STALE', actor,
          'monthly refresh: value no longer present in source; previous value preserved in revision');
        stale.push(s.id);
        repos.articles.articlesUsing(s.id).forEach((a) => affected.add(a.id));
      }
    }
    for (const articleId of affected) {
      const article = repos.articles.byId(articleId);
      if (article?.publication_status === 'published') {
        repos.articles.update(articleId, { publication_status: 'in_review' });
      }
    }
    repos.log('source', sourceId, 'refresh', actor, changed ? 'changed' : 'unchanged',
      { stale_statistics: stale, affected_articles: [...affected] });
    return {
      source_id: sourceId,
      outcome: changed ? 'changed' : 'unchanged',
      stale_statistics: stale,
      affected_articles: [...affected],
      proposal: stale.length
        ? 'regenerate affected articles after re-verification and human approval; canonical URLs unchanged'
        : null,
    };
  }

  return { scheduleMonthlyRefresh, revalidateSource };
}
