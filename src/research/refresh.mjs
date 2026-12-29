// Source revalidation: detect changed/unavailable evidence and flag affected
// statistics/articles for review. Article-level monthly refresh is disabled
// until its intended operation is defined. Never auto-publishes.
import { fingerprint } from '../core/store.mjs';
import { numberAppearsInText } from './extraction.mjs';

export function createRefreshService({ repos, fetcher, verification }) {
  async function revalidateSource(sourceId, { actor = 'refresh' } = {}) {
    const source = await repos.sources.byId(sourceId);
    if (!source) return { source_id: sourceId, outcome: 'missing' };
    const fetched = await fetcher.fetchText(source.source_url, {
      allowedDomains: await repos.registry.enabledDomains(),
    });
    const statistics = (await repos.statistics.bySource(sourceId))
      .filter((s) => ['APPROVED_FOR_PUBLICATION', 'VERIFIED'].includes(s.verification_status));

    if (!fetched.ok) {
      // Keep the statistic, mark unavailable, request review — never delete.
      await repos.sources.update(sourceId, { verification_status: 'unavailable', last_checked_at: new Date().toISOString() });
      const affected = [];
      for (const s of statistics) {
        await verification.transition(s, 'SOURCE_UNAVAILABLE', actor, 'monthly refresh: source unavailable');
        affected.push(...(await repos.articles.articlesUsing(s.id)).map((a) => a.id));
      }
      await repos.log('source', sourceId, 'refresh', actor, 'unavailable', { affected_articles: affected });
      return { source_id: sourceId, outcome: 'unavailable', affected_articles: [...new Set(affected)] };
    }

    const newFingerprint = fingerprint(fetched.finalUrl, fetched.text);
    const changed = source.content_fingerprint && source.content_fingerprint !== newFingerprint;
    await repos.sources.update(sourceId, {
      content_fingerprint: newFingerprint,
      verification_status: 'verified',
      last_checked_at: new Date().toISOString(),
    });
    const stale = [];
    const affected = new Set();
    for (const s of statistics) {
      if (!numberAppearsInText(s.metric_value, fetched.text)) {
        // Preserve previous value in revision history before flagging stale.
        await verification.transition(s, 'STALE', actor,
          'monthly refresh: value no longer present in source; previous value preserved in revision');
        stale.push(s.id);
        (await repos.articles.articlesUsing(s.id)).forEach((a) => affected.add(a.id));
      }
    }
    for (const articleId of affected) {
      const article = await repos.articles.byId(articleId);
      if (article?.publication_status === 'published') {
        await repos.articles.update(articleId, { publication_status: 'in_review' });
      }
    }
    await repos.log('source', sourceId, 'refresh', actor, changed ? 'changed' : 'unchanged',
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

  return { revalidateSource };
}
