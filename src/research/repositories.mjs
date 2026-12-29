// Repository layer: the only code that touches tables. Services depend on
// these interfaces, so the pg adapter can replace the store adapter 1:1.
import { fingerprint } from '../core/store.mjs';

export function createRepositories(store) {
  const log = (entityType, entityId, action, actor, result, details = {}) =>
    store.insert('research_verification_logs', {
      entity_type: entityType, entity_id: String(entityId), action, actor, result, details,
    });

  return {
    store,
    log,
    topics: {
      create: (f) => store.insert('research_topics', { status: 'active', ...f }),
      byId: (id) => store.get('research_topics', id),
      bySlug: (slug) => store.findOne('research_topics', (t) => t.slug === slug),
      list: () => store.all('research_topics'),
    },
    registry: {
      create: (f) => store.insert('research_source_registry', { enabled: true, ...f }),
      list: () => store.all('research_source_registry'),
      enabledDomains: () => new Set(
        store.find('research_source_registry', (r) => r.enabled).map((r) => r.domain)),
      byDomain: (domain) => store.findOne('research_source_registry',
        (r) => domain === r.domain || domain.endsWith(`.${r.domain}`)),
    },
    sources: {
      create: (f) => store.insert('research_sources', {
        reliability_level: 'unassessed', reliability_factors: [],
        extraction_status: 'pending', verification_status: 'pending',
        last_checked_at: null, content_fingerprint: null, metadata: {}, registry_id: null, ...f,
      }),
      byId: (id) => store.get('research_sources', id),
      byCanonicalUrl: (url) => store.findOne('research_sources', (s) => s.canonical_url === url),
      byFingerprint: (fp) => store.findOne('research_sources', (s) => s.content_fingerprint === fp),
      update: (id, patch) => store.update('research_sources', id, patch),
      list: () => store.all('research_sources'),
    },
    statistics: {
      create: (f) => store.insert('research_statistics', {
        verification_status: 'DISCOVERED', confidence_level: 'unassessed',
        rejection_reason: null, approved_by: null, approved_at: null, origin: 'external', ...f,
      }),
      byId: (id) => store.get('research_statistics', id),
      update: (id, patch) => store.update('research_statistics', id, patch),
      list: () => store.all('research_statistics'),
      byTopic: (topicId) => store.find('research_statistics', (s) => s.topic_id === topicId),
      bySource: (sourceId) => store.find('research_statistics', (s) => s.source_id === sourceId),
      byStatus: (status) => store.find('research_statistics', (s) => s.verification_status === status),
      addRevision(statistic, reason, actor) {
        const existing = store.find('research_statistic_revisions',
          (r) => r.statistic_id === statistic.id);
        return store.insert('research_statistic_revisions', {
          statistic_id: statistic.id,
          revision: existing.length + 1,
          snapshot: statistic,
          change_reason: reason,
          changed_by: actor,
        });
      },
      revisions: (id) => store.find('research_statistic_revisions', (r) => r.statistic_id === id),
    },
    evidence: {
      add: (f) => store.insert('research_evidence', { reviewer_notes: null, ...f }),
      byStatistic: (id) => store.find('research_evidence', (e) => e.statistic_id === id),
    },
    articles: {
      create: (f) => store.insert('research_articles', {
        publication_status: 'draft', article_version: 1, seo: {},
        published_at: null, last_reviewed_at: null, next_review_at: null, ...f,
      }),
      byId: (id) => store.get('research_articles', id),
      bySlug: (slug, language = 'ar') => store.findOne('research_articles',
        (a) => a.slug === slug && a.language === language),
      update: (id, patch) => store.update('research_articles', id, patch),
      list: () => store.all('research_articles'),
      linkStatistic: (articleId, statisticId, citationNo) =>
        store.insert('research_article_statistics', {
          article_id: articleId, statistic_id: statisticId, citation_no: citationNo,
        }),
      unlinkAll(articleId) {
        for (const link of store.find('research_article_statistics', (l) => l.article_id === articleId)) {
          store.delete('research_article_statistics', link.id);
        }
      },
      statisticsOf: (articleId) => store
        .find('research_article_statistics', (l) => l.article_id === articleId)
        .sort((a, b) => a.citation_no - b.citation_no),
      articlesUsing: (statisticId) => store
        .find('research_article_statistics', (l) => l.statistic_id === statisticId)
        .map((l) => store.get('research_articles', l.article_id))
        .filter(Boolean),
      addRevision(article, reason, actor) {
        const existing = store.find('research_article_revisions', (r) => r.article_id === article.id);
        return store.insert('research_article_revisions', {
          article_id: article.id, version: existing.length + 1,
          snapshot: article, change_reason: reason, changed_by: actor,
        });
      },
      revisions: (id) => store.find('research_article_revisions', (r) => r.article_id === id),
    },
    jobs: {
      create: (f) => store.insert('research_jobs', {
        status: 'queued', attempts: 0, locked_by: null, lease_expires_at: null,
        last_error: null, payload: {}, ...f,
      }),
      byId: (id) => store.get('research_jobs', id),
      byIdempotencyKey: (key) => store.findOne('research_jobs', (j) => j.idempotency_key === key),
      update: (id, patch) => store.update('research_jobs', id, patch),
      list: () => store.all('research_jobs'),
    },
    logs: {
      list: () => store.all('research_verification_logs'),
      byEntity: (type, id) => store.find('research_verification_logs',
        (l) => l.entity_type === type && l.entity_id === String(id)),
    },
  };
}

export { fingerprint };
