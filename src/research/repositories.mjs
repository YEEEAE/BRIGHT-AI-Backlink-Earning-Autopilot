// Async repository layer (P04): the only code that touches tables. Services
// depend on these interfaces, so the PostgreSQL adapter and the in-memory test
// adapter are interchangeable. Every query is expressed as a targeted filter
// or lookup — never "load the whole table and filter in memory".
import { fingerprint } from '../core/store.mjs';
import { err } from '../core/errors.mjs';
import {
  createEvidenceRecord,
  validateEvidenceRecord,
  assertEvidenceIntegrity,
} from '../core/evidence.mjs';

const EVIDENCE_RECORD_FIELDS = [
  'evidence_id', 'tenant_id', 'source_url', 'canonical_url', 'captured_at',
  'content_fingerprint', 'evidence_type', 'exact_excerpt', 'evidence_class',
  'extracted_value', 'verified_value', 'verification_method',
  'verification_version', 'verification_result', 'actor', 'related_type',
  'related_id', 'evidence_integrity', 'contract_version',
];

function evidenceFromRow(row) {
  if (!row) return null;
  const record = Object.fromEntries(EVIDENCE_RECORD_FIELDS.map((f) => [f, row[f] ?? null]));
  assertEvidenceIntegrity(record);
  return record;
}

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
      bySlug: async (slug) => (await store.select('research_topics', {
        where: [['slug', 'eq', slug]], limit: 1,
      }))[0] || null,
      list: () => store.select('research_topics', { orderBy: [['created_at', 'asc']] }),
    },
    registry: {
      create: (f) => store.insert('research_source_registry', {
        enabled: false, feed_url: null, approval_status: 'pending_review',
        allowed_discovery_methods: ['manual'], reliability_status: 'unassessed',
        publisher_name: f.publisher_name || f.publisher, owner: null, owner_contact: null,
        country: null, language: 'und', last_verified_at: null, approved_by: null,
        approved_at: null, disabled_reason: null, source_metadata: {}, ...f,
      }),
      byId: (id) => store.get('research_source_registry', id),
      update: (id, patch) => store.update('research_source_registry', id, patch),
      list: () => store.select('research_source_registry', { orderBy: [['created_at', 'asc']] }),
      enabledDomains: async () => new Set((await store.select('research_source_registry', {
        where: [['enabled', 'eq', true], ['approval_status', 'eq', 'approved']],
      })).map((r) => r.domain)),
      byDomain: async (domain) => (await store.select('research_source_registry', {
        where: [['domain', 'domainOrSubdomain', domain]], limit: 1,
      }))[0] || null,
    },
    sources: {
      create: (f) => store.insert('research_sources', {
        reliability_level: 'unassessed', reliability_factors: [],
        extraction_status: 'pending', verification_status: 'pending',
        last_checked_at: null, content_fingerprint: null, metadata: {}, registry_id: null, ...f,
      }),
      byId: (id) => store.get('research_sources', id),
      byCanonicalUrl: async (url) => (await store.select('research_sources', {
        where: [['canonical_url', 'eq', url]], limit: 1,
      }))[0] || null,
      byFingerprint: async (fp) => (await store.select('research_sources', {
        where: [['content_fingerprint', 'eq', fp]], limit: 1,
      }))[0] || null,
      update: (id, patch) => store.update('research_sources', id, patch),
      list: () => store.select('research_sources', { orderBy: [['created_at', 'asc']] }),
    },
    statistics: {
      create: (f) => store.insert('research_statistics', {
        verification_status: 'DISCOVERED', confidence_level: 'unassessed',
        rejection_reason: null, approved_by: null, approved_at: null, origin: 'external', ...f,
      }),
      byId: (id) => store.get('research_statistics', id),
      update: (id, patch) => store.update('research_statistics', id, patch),
      list: () => store.select('research_statistics', { orderBy: [['created_at', 'asc']] }),
      byTopic: (topicId) => store.select('research_statistics', {
        where: [['topic_id', 'eq', topicId]], orderBy: [['created_at', 'asc']],
      }),
      bySource: (sourceId) => store.select('research_statistics', {
        where: [['source_id', 'eq', sourceId]], orderBy: [['created_at', 'asc']],
      }),
      byStatus: (status) => store.select('research_statistics', {
        where: [['verification_status', 'eq', status]], orderBy: [['created_at', 'asc']],
      }),
      async addRevision(statistic, reason, actor) {
        const revision = await store.count('research_statistic_revisions', {
          where: [['statistic_id', 'eq', statistic.id]],
        });
        return store.insert('research_statistic_revisions', {
          statistic_id: statistic.id,
          revision: revision + 1,
          snapshot: statistic,
          change_reason: reason,
          changed_by: actor,
        });
      },
      revisions: (id) => store.select('research_statistic_revisions', {
        where: [['statistic_id', 'eq', id]], orderBy: [['revision', 'asc']],
      }),
    },
    evidence: {
      add: (f) => store.insert('research_evidence', { reviewer_notes: null, ...f }),
      byStatistic: (id) => store.select('research_evidence', {
        where: [['statistic_id', 'eq', id]], orderBy: [['created_at', 'asc']],
      }),
    },
    // P04 evidence contract persistence (evidence/1.0.0).
    evidenceRecords: {
      async save(input) {
        const tenantId = store.tenantId;
        if (!tenantId) throw err.validation('tenant context is required to save evidence');
        if (input?.tenant_id !== undefined && input?.tenant_id !== null && input.tenant_id !== tenantId) {
          throw err.forbidden('evidence tenant_id does not match the tenant context');
        }
        let record;
        if (input?.evidence_integrity !== undefined && input?.evidence_integrity !== null) {
          if (input.tenant_id !== tenantId) {
            throw err.conflict('evidence integrity is bound to a different tenant_id');
          }
          record = validateEvidenceRecord(input);
          record.evidence_integrity = input.evidence_integrity;
        } else {
          const { evidence_integrity: _ignored, ...rest } = input || {};
          record = createEvidenceRecord({ ...rest, tenant_id: tenantId });
        }
        // Verify the digest before persisting so tampered records cannot enter.
        assertEvidenceIntegrity(record);
        const row = await store.insert('evidence_records', {
          evidence_id: record.evidence_id,
          source_url: record.source_url,
          canonical_url: record.canonical_url,
          captured_at: record.captured_at,
          content_fingerprint: record.content_fingerprint,
          evidence_type: record.evidence_type,
          exact_excerpt: record.exact_excerpt,
          evidence_class: record.evidence_class,
          extracted_value: record.extracted_value,
          verified_value: record.verified_value,
          verification_method: record.verification_method,
          verification_version: record.verification_version,
          verification_result: record.verification_result,
          actor: record.actor,
          related_type: record.related_type,
          related_id: record.related_id,
          evidence_integrity: record.evidence_integrity,
          contract_version: record.contract_version,
        });
        return evidenceFromRow(row);
      },
      async byEvidenceId(evidenceId) {
        const row = (await store.select('evidence_records', {
          where: [['evidence_id', 'eq', evidenceId]], limit: 1,
        }))[0];
        return evidenceFromRow(row || null);
      },
      async byRelated(relatedType, relatedId) {
        const rows = await store.select('evidence_records', {
          where: [['related_type', 'eq', relatedType], ['related_id', 'eq', relatedId]],
          orderBy: [['created_at', 'asc']],
        });
        return rows.map(evidenceFromRow);
      },
      async list() {
        const rows = await store.select('evidence_records', {
          orderBy: [['created_at', 'asc']],
        });
        return rows.map(evidenceFromRow);
      },
    },
    articles: {
      create: (f) => store.insert('research_articles', {
        publication_status: 'draft', article_version: 1, seo: {},
        published_at: null, last_reviewed_at: null, next_review_at: null, ...f,
      }),
      byId: (id) => store.get('research_articles', id),
      bySlug: async (slug, language = 'ar') => (await store.select('research_articles', {
        where: [['slug', 'eq', slug], ['language', 'eq', language]], limit: 1,
      }))[0] || null,
      update: (id, patch) => store.update('research_articles', id, patch),
      list: () => store.select('research_articles', { orderBy: [['created_at', 'asc']] }),
      linkStatistic: (articleId, statisticId, citationNo) =>
        store.insert('research_article_statistics', {
          article_id: articleId, statistic_id: statisticId, citation_no: citationNo,
        }),
      async unlinkAll(articleId) {
        await store.deleteWhere('research_article_statistics', [['article_id', 'eq', articleId]]);
      },
      statisticsOf: (articleId) => store.select('research_article_statistics', {
        where: [['article_id', 'eq', articleId]], orderBy: [['citation_no', 'asc']],
      }),
      async articlesUsing(statisticId) {
        const links = await store.select('research_article_statistics', {
          where: [['statistic_id', 'eq', statisticId]],
        });
        if (!links.length) return [];
        const ids = [...new Set(links.map((l) => l.article_id))];
        const articles = await store.select('research_articles', { where: [['id', 'in', ids]] });
        const byId = new Map(articles.map((a) => [a.id, a]));
        return links.map((l) => byId.get(l.article_id)).filter(Boolean);
      },
      async addRevision(article, reason, actor) {
        const version = await store.count('research_article_revisions', {
          where: [['article_id', 'eq', article.id]],
        });
        return store.insert('research_article_revisions', {
          article_id: article.id, version: version + 1,
          snapshot: article, change_reason: reason, changed_by: actor,
        });
      },
      revisions: (id) => store.select('research_article_revisions', {
        where: [['article_id', 'eq', id]], orderBy: [['version', 'asc']],
      }),
    },
    jobs: {
      create: (f) => store.insert('research_jobs', {
        status: 'queued', attempts: 0, locked_by: null, lease_expires_at: null,
        last_error: null, started_at: null, finished_at: null, last_error_code: null,
        payload: {}, ...f,
      }),
      createIdempotent: (f) => store.insertIfAbsent('research_jobs', {
        status: 'queued', attempts: 0, locked_by: null, lease_expires_at: null,
        last_error: null, started_at: null, finished_at: null, last_error_code: null,
        payload: {}, ...f,
      }, ['tenant_id', 'idempotency_key']),
      updateWhere: (where, patch) => store.updateWhere('research_jobs', where, patch),
      claimOne: (options) => store.claimOne('research_jobs', options),
      byId: (id) => store.get('research_jobs', id),
      byIdempotencyKey: async (key) => (await store.select('research_jobs', {
        where: [['idempotency_key', 'eq', key]], limit: 1,
      }))[0] || null,
      update: (id, patch) => store.update('research_jobs', id, patch),
      list: () => store.select('research_jobs', { orderBy: [['created_at', 'asc']] }),
      runnable: (t) => store.select('research_jobs', {
        where: [
          ['status', 'in', ['queued', 'running']],
          ['run_after', 'lte', t.toISOString()],
          { any: [['lease_expires_at', 'isNull'], ['lease_expires_at', 'lte', t.toISOString()]] },
        ],
        orderBy: [['run_after', 'asc'], ['created_at', 'asc']],
      }),
    },
    logs: {
      list: () => store.select('research_verification_logs', { orderBy: [['created_at', 'asc']] }),
      byEntity: (type, id) => store.select('research_verification_logs', {
        where: [['entity_type', 'eq', type], ['entity_id', 'eq', String(id)]],
        orderBy: [['created_at', 'asc']],
      }),
    },
  };
}

export { fingerprint };
