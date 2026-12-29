// In-memory store enforcing the same constraints as migrations/ (FK, unique,
// append-only logs, tenant scoping). Local/test adapter behind the repository
// layer; production swaps in a pg Pool adapter with raw SQL against the same
// table/column names. Every tenant-owned row carries tenant_id (SaaS-ready).
import { randomUUID, createHash } from 'node:crypto';
import { err } from './errors.mjs';

export const TENANT_TABLES = [
  'research_topics', 'research_source_registry', 'research_sources',
  'research_statistics', 'research_evidence', 'research_statistic_revisions',
  'research_articles', 'research_article_statistics', 'research_article_revisions',
  'research_verification_logs', 'research_jobs',
  'opportunities', 'outreach_campaigns', 'outreach_templates',
  'outreach_messages', 'backlinks', 'backlink_checks', 'audit_logs',
];
export const TABLES = ['tenants', ...TENANT_TABLES];

const UNIQUE = {
  tenants: [['slug']],
  research_topics: [['tenant_id', 'slug']],
  research_source_registry: [['tenant_id', 'domain']],
  research_sources: [['tenant_id', 'canonical_url'], ['tenant_id', 'content_fingerprint']],
  research_articles: [['tenant_id', 'canonical_url'], ['tenant_id', 'slug', 'language']],
  research_jobs: [['tenant_id', 'idempotency_key']],
  research_article_statistics: [['article_id', 'statistic_id'], ['article_id', 'citation_no']],
  research_statistic_revisions: [['statistic_id', 'revision']],
  research_article_revisions: [['article_id', 'version']],
  opportunities: [['tenant_id', 'type', 'target_page_url']],
  outreach_campaigns: [['tenant_id', 'name']],
  outreach_templates: [['tenant_id', 'name']],
  backlinks: [['tenant_id', 'source_url', 'target_url']],
};

const FK = {
  research_sources: [['registry_id', 'research_source_registry', true]],
  research_statistics: [
    ['topic_id', 'research_topics', false],
    ['source_id', 'research_sources', false], // never null: no stat without source
  ],
  research_evidence: [
    ['statistic_id', 'research_statistics', false],
    ['source_id', 'research_sources', false],
  ],
  research_statistic_revisions: [['statistic_id', 'research_statistics', false]],
  research_articles: [['topic_id', 'research_topics', false]],
  research_article_statistics: [
    ['article_id', 'research_articles', false],
    ['statistic_id', 'research_statistics', false],
  ],
  research_article_revisions: [['article_id', 'research_articles', false]],
  opportunities: [['research_article_id', 'research_articles', true]],
  outreach_messages: [
    ['campaign_id', 'outreach_campaigns', false],
    ['opportunity_id', 'opportunities', true],
    ['template_id', 'outreach_templates', true],
  ],
  backlinks: [['opportunity_id', 'opportunities', true]],
  backlink_checks: [['backlink_id', 'backlinks', false]],
};

const APPEND_ONLY = new Set(['research_verification_logs', 'audit_logs', 'backlink_checks']);

export function fingerprint(...parts) {
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export class Store {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.tables = Object.fromEntries(TABLES.map((t) => [t, new Map()]));
  }
  #checkConstraints(table, row, ignoreId = null) {
    if (TENANT_TABLES.includes(table)) {
      if (!row.tenant_id) throw err.validation(`${table}.tenant_id is required`);
      if (!this.tables.tenants.has(row.tenant_id)) {
        throw err.validation(`${table}.tenant_id references missing tenants row`);
      }
    }
    for (const cols of UNIQUE[table] || []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      for (const other of this.tables[table].values()) {
        if (other.id === ignoreId) continue;
        if (cols.every((c) => other[c] === row[c])) {
          throw err.conflict(`unique violation on ${table}(${cols.join(',')})`);
        }
      }
    }
    for (const [col, refTable, nullable] of FK[table] || []) {
      if (row[col] === null || row[col] === undefined) {
        if (!nullable) throw err.validation(`${table}.${col} is required`);
        continue;
      }
      const ref = this.tables[refTable].get(row[col]);
      if (!ref) throw err.validation(`${table}.${col} references missing ${refTable} row`);
      // Cross-tenant references are refused, not silently allowed.
      if (TENANT_TABLES.includes(table) && TENANT_TABLES.includes(refTable)
        && ref.tenant_id !== row.tenant_id) {
        throw err.forbidden(`${table}.${col} references another tenant's ${refTable} row`);
      }
    }
  }
  insert(table, fields) {
    const ts = this.now().toISOString();
    const row = { id: randomUUID(), created_at: ts, updated_at: ts, ...fields };
    this.#checkConstraints(table, row);
    this.tables[table].set(row.id, row);
    return structuredClone(row);
  }
  update(table, id, patch) {
    if (APPEND_ONLY.has(table)) throw err.forbidden(`${table} is append-only`);
    const current = this.tables[table].get(id);
    if (!current) throw err.notFound(`${table} ${id}`);
    const next = { ...current, ...patch, id, tenant_id: current.tenant_id, updated_at: this.now().toISOString() };
    this.#checkConstraints(table, next, id);
    this.tables[table].set(id, next);
    return structuredClone(next);
  }
  delete(table, id) {
    if (APPEND_ONLY.has(table)) throw err.forbidden(`${table} is append-only`);
    return this.tables[table].delete(id);
  }
  get(table, id) {
    const row = this.tables[table].get(id);
    return row ? structuredClone(row) : null;
  }
  all(table) { return [...this.tables[table].values()].map((r) => structuredClone(r)); }
  find(table, predicate) { return this.all(table).filter(predicate); }
  findOne(table, predicate) { return this.find(table, predicate)[0] || null; }
  count(table) { return this.tables[table].size; }
}

// Tenant-scoped view: injects tenant_id on insert, filters reads, refuses
// cross-tenant get/update/delete. Services never see other tenants' rows.
export function scopedStore(store, tenantId) {
  const own = (row) => row && (row.tenant_id === tenantId || row.id === tenantId);
  return {
    raw: store,
    tenantId,
    insert(table, fields) {
      if (table === 'tenants') throw err.forbidden('tenants are managed at platform level');
      return store.insert(table, { ...fields, tenant_id: tenantId });
    },
    update(table, id, patch) {
      if (!own(store.get(table, id))) throw err.notFound(`${table} ${id}`);
      return store.update(table, id, patch);
    },
    delete(table, id) {
      if (!own(store.get(table, id))) return false;
      return store.delete(table, id);
    },
    get(table, id) {
      const row = store.get(table, id);
      return own(row) ? row : null;
    },
    all(table) { return store.all(table).filter(own); },
    find(table, predicate) { return this.all(table).filter(predicate); },
    findOne(table, predicate) { return this.find(table, predicate)[0] || null; },
    count(table) { return this.all(table).length; },
  };
}
