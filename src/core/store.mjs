// In-memory store enforcing the same constraints as migrations/ (FK, unique,
// append-only logs, tenant scoping). It is the test adapter behind the async
// repository layer; production uses the PostgreSQL adapter with the same
// table/column names and constraint semantics. Every tenant-owned row carries
// tenant_id (SaaS-ready).
import { randomUUID, createHash } from 'node:crypto';
import { err } from './errors.mjs';

export const TENANT_TABLES = [
  'research_topics', 'research_source_registry', 'research_sources',
  'research_statistics', 'research_evidence', 'research_statistic_revisions',
  'research_articles', 'research_article_statistics', 'research_article_revisions',
  'research_verification_logs', 'research_jobs',
  'opportunities', 'outreach_campaigns', 'outreach_templates',
  'outreach_messages', 'backlinks', 'backlink_checks', 'audit_logs',
  // P04: evidence contract, RBAC identities, transactional outbox
  'evidence_records', 'tenant_actors', 'actor_api_keys',
  'outbox_events', 'outbox_event_history',
  // P06 discovery, imports, AEO/GEO and provenance.
  'analytics_import_batches', 'analytics_metrics', 'discovery_providers',
  'discovery_candidates', 'aeo_observations', 'phase06_evidence',
  'opportunity_score_runs', 'opportunity_score_factors', 'opportunity_score_vetoes',
  // P08 content intelligence, claim maps, validation and editorial approvals.
  'research_content_briefs', 'research_article_claims',
  'research_editorial_validation_runs', 'research_article_approvals',
  'research_article_approval_invalidations',
  // P09 outreach governance: encrypted contacts, suppression, template versions,
  // immutable approval snapshots, delivery events and relationship history.
  'outreach_contacts', 'outreach_suppressions', 'outreach_template_versions',
  'outreach_message_revisions', 'outreach_message_approvals',
  'outreach_message_approval_invalidations', 'outreach_delivery_events',
  'outreach_relationship_events',
];
// P05 platform-level tables (not tenant-owned): worker heartbeats and hashed
// rate-limit buckets. They carry no tenant data or personal identifiers.
export const PLATFORM_TABLES = ['worker_heartbeats', 'rate_limit_buckets'];
export const TABLES = ['tenants', ...TENANT_TABLES, ...PLATFORM_TABLES];

const UNIQUE = {
  tenants: [['slug']],
  worker_heartbeats: [['worker_id']],
  rate_limit_buckets: [['bucket_key']],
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
  evidence_records: [['tenant_id', 'evidence_id']],
  tenant_actors: [['tenant_id', 'name']],
  actor_api_keys: [['key_hash']],
  outbox_events: [['tenant_id', 'idempotency_key']],
  analytics_metrics: [['tenant_id', 'import_batch_id', 'metric_name', 'reporting_date', 'dimensions']],
  discovery_providers: [['tenant_id', 'provider_id']],
  discovery_candidates: [['tenant_id', 'dedupe_key']],
  phase06_evidence: [['tenant_id', 'evidence_id']],
  opportunity_score_runs: [['tenant_id', 'opportunity_id', 'model_version', 'input_fingerprint']],
  research_article_claims: [['tenant_id', 'article_id', 'article_version', 'claim_key']],
  research_article_approvals: [['tenant_id', 'article_id', 'article_version', 'snapshot_sha256', 'decision']],
  research_article_approval_invalidations: [['tenant_id', 'approval_id']],
  outreach_contacts: [['tenant_id', 'email_hash']],
  outreach_suppressions: [['tenant_id', 'suppression_key']],
  outreach_template_versions: [['tenant_id', 'template_id', 'version']],
  outreach_message_revisions: [['tenant_id', 'message_id', 'message_version']],
  outreach_message_approvals: [
    ['tenant_id', 'message_id', 'message_version', 'recipient_hash', 'subject_hash', 'body_hash', 'decision'],
  ],
  outreach_message_approval_invalidations: [['tenant_id', 'approval_id']],
  outreach_delivery_events: [['tenant_id', 'provider', 'provider_event_id']],
  outreach_relationship_events: [],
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
  research_articles: [
    ['topic_id', 'research_topics', false],
    ['brief_id', 'research_content_briefs', true],
  ],
  research_content_briefs: [['topic_id', 'research_topics', false]],
  research_article_claims: [
    ['article_id', 'research_articles', false],
    ['statistic_id', 'research_statistics', true],
  ],
  research_editorial_validation_runs: [['article_id', 'research_articles', false]],
  research_article_approvals: [
    ['article_id', 'research_articles', false],
    ['validation_run_id', 'research_editorial_validation_runs', true],
  ],
  research_article_approval_invalidations: [
    ['approval_id', 'research_article_approvals', false],
    ['article_id', 'research_articles', false],
  ],
  research_article_statistics: [
    ['article_id', 'research_articles', false],
    ['statistic_id', 'research_statistics', false],
  ],
  research_article_revisions: [['article_id', 'research_articles', false]],
  opportunities: [['research_article_id', 'research_articles', true], ['latest_score_run_id', 'opportunity_score_runs', true]],
  outreach_messages: [
    ['campaign_id', 'outreach_campaigns', false],
    ['opportunity_id', 'opportunities', true],
    ['template_id', 'outreach_templates', true],
    ['contact_id', 'outreach_contacts', true],
    ['template_version_id', 'outreach_template_versions', true],
    ['approval_id', 'outreach_message_approvals', true],
    ['scoring_run_id', 'opportunity_score_runs', true],
    ['article_id', 'research_articles', true],
    ['outbox_event_id', 'outbox_events', true],
  ],
  outreach_suppressions: [
    ['campaign_id', 'outreach_campaigns', true],
    ['message_id', 'outreach_messages', true],
  ],
  outreach_template_versions: [['template_id', 'outreach_templates', false]],
  outreach_message_revisions: [
    ['message_id', 'outreach_messages', false],
    ['template_version_id', 'outreach_template_versions', true],
  ],
  outreach_message_approvals: [
    ['message_id', 'outreach_messages', false],
    ['contact_id', 'outreach_contacts', false],
    ['opportunity_id', 'opportunities', false],
    ['scoring_run_id', 'opportunity_score_runs', false],
    ['template_id', 'outreach_templates', true],
    ['template_version_id', 'outreach_template_versions', true],
    ['article_id', 'research_articles', true],
  ],
  outreach_message_approval_invalidations: [
    ['approval_id', 'outreach_message_approvals', false],
    ['message_id', 'outreach_messages', false],
  ],
  outreach_delivery_events: [
    ['message_id', 'outreach_messages', true],
    ['campaign_id', 'outreach_campaigns', true],
  ],
  outreach_relationship_events: [
    ['contact_id', 'outreach_contacts', true],
    ['opportunity_id', 'opportunities', true],
    ['campaign_id', 'outreach_campaigns', true],
    ['message_id', 'outreach_messages', true],
    ['backlink_id', 'backlinks', true],
  ],
  backlinks: [['opportunity_id', 'opportunities', true]],
  backlink_checks: [['backlink_id', 'backlinks', false]],
  actor_api_keys: [['actor_id', 'tenant_actors', false]],
  outbox_event_history: [['outbox_id', 'outbox_events', false]],
  analytics_metrics: [['import_batch_id', 'analytics_import_batches', false]],
  opportunity_score_factors: [['score_run_id', 'opportunity_score_runs', false]],
  opportunity_score_vetoes: [['score_run_id', 'opportunity_score_runs', false]],
  opportunity_score_runs: [['opportunity_id', 'opportunities', false]],
  discovery_candidates: [['promoted_opportunity_id', 'opportunities', true]],
};

const APPEND_ONLY = new Set([
  'research_verification_logs', 'audit_logs', 'backlink_checks',
  'evidence_records', 'outbox_event_history',
  'phase06_evidence', 'opportunity_score_runs', 'opportunity_score_factors', 'opportunity_score_vetoes',
  'research_editorial_validation_runs', 'research_article_approvals',
  'research_article_approval_invalidations',
  'outreach_suppressions', 'outreach_template_versions', 'outreach_message_revisions',
  'outreach_message_approvals', 'outreach_message_approval_invalidations',
  'outreach_delivery_events', 'outreach_relationship_events',
]);

export function isAppendOnly(table) { return APPEND_ONLY.has(table); }

export function fingerprint(...parts) {
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export class Store {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.tables = Object.fromEntries(TABLES.map((t) => [t, new Map()]));
  }
  #checkConstraints(table, row, ignoreId = null) {
    if (!this.tables[table]) throw err.validation(`${table} is not a known table`);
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
        if (cols.every((c) => {
          const left = other[c]; const right = row[c];
          if (left && right && typeof left === 'object' && typeof right === 'object') return JSON.stringify(left) === JSON.stringify(right);
          return left === right;
        })) {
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
    // P08 preflight (evidence referential integrity): a non-null
    // research_article_claims.evidence_id must reference an existing
    // evidence_records row (tenant_id, evidence_id) for the same tenant.
    if (table === 'research_article_claims' && row.evidence_id !== null && row.evidence_id !== undefined) {
      const found = [...this.tables.evidence_records.values()].some(
        (ev) => ev.tenant_id === row.tenant_id && ev.evidence_id === row.evidence_id,
      );
      if (!found) {
        throw err.validation('research_article_claims.evidence_id references a missing evidence_records row');
      }
    }
  }
  insert(table, fields) {
    if (APPEND_ONLY.has(table) && fields && fields.id !== undefined) {
      // id is generated by the store; caller-supplied ids are ignored below.
    }
    const ts = this.now().toISOString();
    const row = { id: randomUUID(), created_at: ts, updated_at: ts, ...fields };
    row.created_at = row.created_at ?? ts;
    row.updated_at = row.updated_at ?? ts;
    this.#checkConstraints(table, row);
    this.tables[table].set(row.id, row);
    return structuredClone(row);
  }
  // Atomic idempotent insert equivalent to PostgreSQL
  // INSERT ... ON CONFLICT (cols) DO NOTHING RETURNING *. Returning the
  // existing row (instead of throwing) lets enqueue logic inspect the payload
  // without aborting the surrounding transaction.
  insertIfAbsent(table, fields, conflictColumns = []) {
    if (!Array.isArray(conflictColumns) || conflictColumns.length === 0) {
      throw err.validation('insertIfAbsent requires conflict columns');
    }
    if (!this.tables[table]) throw err.validation(`${table} is not a known table`);
    for (const col of conflictColumns) {
      if (fields?.[col] === undefined || fields?.[col] === null) {
        // A null conflict key never conflicts; fall through to the normal insert.
        return { row: this.insert(table, fields), inserted: true };
      }
    }
    for (const existing of this.tables[table].values()) {
      if (conflictColumns.every((col) => existing[col] === fields[col])) {
        return { row: structuredClone(existing), inserted: false };
      }
    }
    return { row: this.insert(table, fields), inserted: true };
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
    const row = this.tables[table]?.get(id);
    return row ? structuredClone(row) : null;
  }
  all(table) {
    if (!this.tables[table]) throw err.validation(`${table} is not a known table`);
    return [...this.tables[table].values()].map((r) => structuredClone(r));
  }
  find(table, predicate) { return this.all(table).filter(predicate); }
  findOne(table, predicate) { return this.find(table, predicate)[0] || null; }
  count(table) { return this.tables[table].size; }
}

// Async tenant-scoped view over an async adapter (memory or PostgreSQL).
// Injects tenant_id on insert, filters reads, refuses cross-tenant
// get/update/delete, and runs every tenant operation inside an adapter
// transaction context (set_config('app.tenant_id', $1, true) on PostgreSQL).
export function scopedStore(adapter, tenantId) {
  if (!tenantId) throw err.validation('tenantId is required');
  const inTransaction = Boolean(adapter.inTransaction);
  const assertTenantTable = (table) => {
    if (table === 'tenants') throw err.forbidden('tenants are managed at platform level');
    if (!TENANT_TABLES.includes(table)) throw err.validation(`${table} is not tenant-scoped`);
  };
  const op = (fn) => {
    if (adapter.inTransaction) return fn(adapter);
    return adapter.runTenantOperation(tenantId, (tx) => fn(tx));
  };
  const scoped = {
    tenantId,
    inTransaction,
    async insert(table, fields) {
      assertTenantTable(table);
      if (fields?.tenant_id !== undefined && fields?.tenant_id !== null && fields.tenant_id !== tenantId) {
        throw err.forbidden('cross-tenant insert refused');
      }
      const row = { ...fields, tenant_id: tenantId };
      return op((tx) => tx.insert(table, row));
    },
    async update(table, id, patch) {
      assertTenantTable(table);
      if (patch?.tenant_id !== undefined && patch?.tenant_id !== null && patch.tenant_id !== tenantId) {
        throw err.forbidden('changing tenant_id is refused');
      }
      const clean = { ...patch };
      delete clean.id;
      delete clean.tenant_id;
      return op(async (tx) => {
        const existing = await tx.get(table, id);
        if (!existing || existing.tenant_id !== tenantId) throw err.notFound(`${table} ${id}`);
        return tx.update(table, id, clean);
      });
    },
    async delete(table, id) {
      assertTenantTable(table);
      return op(async (tx) => {
        const existing = await tx.get(table, id);
        if (!existing || existing.tenant_id !== tenantId) return false;
        return tx.delete(table, id);
      });
    },
    async get(table, id) {
      assertTenantTable(table);
      return op(async (tx) => {
        const row = await tx.get(table, id);
        return row && row.tenant_id === tenantId ? row : null;
      });
    },
    async select(table, options = {}) {
      assertTenantTable(table);
      const base = options || {};
      const where = [['tenant_id', 'eq', tenantId], ...(base.where || [])];
      return op((tx) => tx.select(table, { ...base, where }));
    },
    async count(table, options = {}) {
      assertTenantTable(table);
      const where = [['tenant_id', 'eq', tenantId], ...((options || {}).where || [])];
      return op((tx) => tx.count(table, { ...(options || {}), where }));
    },
    async countGroups(table, options = {}) {
      assertTenantTable(table);
      const where = [['tenant_id', 'eq', tenantId], ...((options || {}).where || [])];
      return op((tx) => tx.countGroups(table, { ...(options || {}), where }));
    },
    async deleteWhere(table, where = []) {
      assertTenantTable(table);
      const full = [['tenant_id', 'eq', tenantId], ...where];
      return op((tx) => tx.deleteWhere(table, full));
    },
    async insertIfAbsent(table, fields, conflictColumns = []) {
      assertTenantTable(table);
      if (fields?.tenant_id !== undefined && fields?.tenant_id !== null && fields.tenant_id !== tenantId) {
        throw err.forbidden('cross-tenant insert refused');
      }
      const row = { ...fields, tenant_id: tenantId };
      const conflict = Array.isArray(conflictColumns) && conflictColumns.includes('tenant_id')
        ? conflictColumns
        : ['tenant_id', ...(conflictColumns || [])];
      return op((tx) => tx.insertIfAbsent(table, row, conflict));
    },
    async updateWhere(table, where = [], patch) {
      assertTenantTable(table);
      if (patch?.tenant_id !== undefined && patch?.tenant_id !== null && patch.tenant_id !== tenantId) {
        throw err.forbidden('changing tenant_id is refused');
      }
      const clean = { ...patch };
      delete clean.id;
      delete clean.tenant_id;
      const full = [['tenant_id', 'eq', tenantId], ...(where || [])];
      return op((tx) => tx.updateWhere(table, full, clean));
    },
    async claimOne(table, options = {}) {
      assertTenantTable(table);
      const where = [['tenant_id', 'eq', tenantId], ...(options.where || [])];
      return op((tx) => tx.claimOne(table, { ...options, where }));
    },
    async transaction(fn) {
      if (adapter.inTransaction) throw err.conflict('nested transactions are not supported');
      return adapter.withTenantTransaction(tenantId, async (txAdapter) => {
        const txScoped = scopedStore(txAdapter, tenantId);
        return fn(txScoped);
      });
    },
  };
  return scoped;
}
