import { createHash, randomUUID } from 'node:crypto';
import { err } from '../core/errors.mjs';

const HASH = (value) => createHash('sha256').update(value).digest('hex');
const METHODS = new Set(['manual', 'feed', 'api', 'licensed_export']);
const CANDIDATE_TYPES = new Set([
  'brand_mention', 'unlinked_mention', 'broken_link', 'resource_page',
  'editorial_publication', 'research_reference',
]);
const CANDIDATE_STATUS = new Set(['discovered', 'enriched', 'qualified', 'review', 'approved', 'rejected', 'duplicate', 'disqualified']);

function cleanText(value, field, max = 500) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw err.validation(`${field} is required and must be at most ${max} characters`);
  return value.trim();
}
function canonicalUrl(raw, field = 'url') {
  let url;
  try { url = new URL(cleanText(raw, field, 2000)); } catch { throw err.validation(`${field} must be an absolute HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password) throw err.validation(`${field} must be an absolute HTTPS URL without credentials`);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (/^(utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.hostname = url.hostname.toLowerCase();
  return url.href;
}
function dateOnly(value, field) {
  const raw = String(value);
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0,10) !== raw) throw err.validation(`${field} must be a valid YYYY-MM-DD date`);
  return value;
}
function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw err.validation(`${field} must be an object`);
  return value;
}

// RFC 4180 style CSV state machine. It preserves quoted commas/newlines and
// escaped quotes; malformed quote sequences fail the whole preview.
export function parseCsv(text) {
  if (typeof text !== 'string' || !text.trim()) throw err.validation('CSV content is empty');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = []; let row = []; let cell = ''; let quoted = false; let closed = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') { quoted = false; closed = true; }
      else cell += ch;
      continue;
    }
    if (closed && ch !== ',' && ch !== '\n' && ch !== '\r' && !/\s/.test(ch)) throw err.validation(`unexpected character after quoted field at offset ${i}`);
    if (ch === '"') {
      if (cell.trim()) throw err.validation(`quote inside unquoted field at offset ${i}`);
      cell = ''; quoted = true; closed = false;
    } else if (ch === ',') { row.push(cell); cell = ''; closed = false; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = ''; closed = false;
    } else { cell += ch; if (!/\s/.test(ch)) closed = false; }
  }
  if (quoted) throw err.validation('CSV has an unterminated quoted field');
  if (cell.length || row.length || closed) { row.push(cell); rows.push(row); }
  const nonempty = rows.filter((r) => r.some((v) => v.trim() !== ''));
  if (!nonempty.length) throw err.validation('CSV has no rows');
  const headers = nonempty[0].map((h) => h.trim().toLowerCase());
  if (headers.some((h) => !h) || new Set(headers).size !== headers.length) throw err.validation('CSV headers must be non-empty and unique');
  return nonempty.slice(1).map((cells, index) => ({
    line: index + 2,
    row: Object.fromEntries(headers.map((header, col) => [header, cells[col] ?? ''])),
    width: cells.length,
  }));
}

const PROVIDER_SCHEMAS = Object.freeze({
  gsc: {
    required: ['date', 'clicks', 'impressions'], allowed: ['date','clicks','impressions','ctr','position','query','page','country','device'],
    metrics: { clicks: 'click', impressions: 'impression', ctr: 'ratio', position: 'position' },
  },
  ga4: {
    required: ['date'], allowed: ['date','sessions','users','engaged_sessions','engagement_rate','conversions','landing_page','source_medium'],
    metrics: { sessions: 'session', users: 'user', engaged_sessions: 'session', engagement_rate: 'ratio', conversions: 'conversion' },
  },
  bing: {
    required: ['date'], allowed: ['date','clicks','impressions','ctr','average_position','query','page','country','device'],
    metrics: { clicks: 'click', impressions: 'impression', ctr: 'ratio', average_position: 'position' },
  },
});

export function previewAnalyticsCsv({ provider, property_id, date_from, date_to, csv, header_mapping = {} }, { maxBytes = 2 * 1024 * 1024 } = {}) {
  if (typeof csv !== 'string') throw err.validation('CSV content must be a string');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw err.validation('CSV maximum size must be a positive integer');
  if (Buffer.byteLength(csv, 'utf8') > maxBytes) throw err.payloadTooLarge(`CSV exceeds the ${maxBytes}-byte import limit`);
  if (!PROVIDER_SCHEMAS[provider]) throw err.validation('provider must be gsc, ga4, or bing');
  const schema = PROVIDER_SCHEMAS[provider];
  const property = cleanText(property_id, 'property_id', 300);
  dateOnly(date_from, 'date_from'); dateOnly(date_to, 'date_to');
  if (date_from > date_to) throw err.validation('date_from must not be after date_to');
  const parsed = parseCsv(csv);
  if (!parsed.length) throw err.validation('CSV has headers but no data rows');
  const first = parsed[0]?.row || {};
  const headers = Object.keys(first);
  const mapping = { ...Object.fromEntries(headers.map((h) => [h, h])), ...header_mapping };
  const normalizedRows = parsed.map(({ line, row, width }) => {
    const mapped = {};
    for (const [source, target] of Object.entries(mapping)) if (target) mapped[target] = row[source];
    const errors = [];
    if (width !== headers.length) errors.push('column_count_mismatch');
    for (const name of schema.required) if (!mapped[name]?.trim()) errors.push(`missing_${name}`);
    if (mapped.date) {
      try { dateOnly(mapped.date, 'date'); if (mapped.date < date_from || mapped.date > date_to) errors.push('date_outside_batch_range'); }
      catch { errors.push('invalid_date'); }
    }
    for (const field of Object.keys(mapped)) {
      if (!schema.allowed.includes(field)) { errors.push(`unsupported_column_${field}`); continue; }
      if (schema.metrics[field] && mapped[field] !== '') {
        const value = Number(mapped[field].trim().replaceAll(',', ''));
        if (!Number.isFinite(value) || value < 0) errors.push(`invalid_${field}`);
      }
    }
    const normalized = {};
    for (const [field, unit] of Object.entries(schema.metrics)) if (mapped[field] !== undefined && mapped[field] !== '') {
      const raw = mapped[field].trim(); normalized[field] = { value: Number(raw.replaceAll(',', '')), unit };
    }
    const dimensions = Object.fromEntries(['query','page','country','device','landing_page','source_medium'].filter((k) => mapped[k] !== undefined && mapped[k] !== '').map((k) => [k, mapped[k].trim()]));
    return { line, date: mapped.date, metrics: normalized, dimensions, errors };
  });
  const seen = new Set(); let duplicates = 0;
  for (const row of normalizedRows) {
    const key = JSON.stringify([row.date, row.metrics, row.dimensions]);
    if (seen.has(key)) { row.errors.push('duplicate_row'); duplicates += 1; } else seen.add(key);
  }
  const accepted = normalizedRows.filter((r) => !r.errors.length);
  const rejected = normalizedRows.filter((r) => r.errors.length);
  return {
    provider, property_id: property, date_from, date_to, row_count: normalizedRows.length,
    accepted_rows: accepted.length, rejected_rows: rejected.length, duplicate_rows: duplicates,
    rows: accepted, errors: rejected.map(({ line, errors }) => ({ line, errors })),
    file_hash: HASH(String(csv).replace(/^\uFEFF/, '')),
  };
}

export const DEFAULT_DISCOVERY_PROVIDERS = Object.freeze([
  { provider_id: 'manual', provider_name: 'Manual Evidence Entry', capabilities: ['brand_mentions','unlinked_mentions','broken_links','resource_pages','editorial_publications','research_references'], authentication_mode: 'none', rate_limit: null, timeout_ms: 0, status: 'enabled', discovery_methods: ['manual'] },
  { provider_id: 'mock', provider_name: 'Synthetic Contract Provider', capabilities: ['brand_mentions','resource_pages','research_references'], authentication_mode: 'none', rate_limit: { per_minute: 0 }, timeout_ms: 1000, status: 'disabled', discovery_methods: ['manual'] },
]);

export function createPhase06Services({ store, repos, audit, fetcher, providerAdapters = {}, maxCsvBytes = 2 * 1024 * 1024, now = () => new Date() }) {
  const log = (type, id, action, actor, result, details = {}) => audit(type, id, action, actor, result, details);

  const sources = {
    async register(input, actor) {
      const url = canonicalUrl(`https://${cleanText(input.domain, 'domain', 253).toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '')}`,'domain');
      const domain = new URL(url).hostname;
      const allowed = Array.isArray(input.allowed_discovery_methods) ? [...new Set(input.allowed_discovery_methods)] : ['manual'];
      if (allowed.some((m) => !METHODS.has(m))) throw err.validation('allowed_discovery_methods contains an unsupported method');
      const existing = await repos.registry.byDomain(domain);
      if (existing) return { source: existing, deduplicated: true };
      const row = await repos.registry.create({
        domain, publisher: cleanText(input.publisher_name || input.publisher, 'publisher_name', 300),
        publisher_name: cleanText(input.publisher_name || input.publisher, 'publisher_name', 300),
        source_type: cleanText(input.source_type, 'source_type', 60), owner: input.owner || null,
        owner_contact: input.owner_contact || null, country: input.country || null,
        language: input.language || 'und', reliability_status: input.reliability_status || 'unassessed',
        approval_status: 'pending_review', allowed_discovery_methods: allowed,
        feed_url: input.feed_url ? canonicalUrl(input.feed_url, 'feed_url') : null,
        last_verified_at: null, approved_by: null, approved_at: null,
        disabled_reason: null, source_metadata: input.source_metadata || {}, enabled: false,
      });
      await log('trusted_source', row.id, 'register', actor, 'pending_review', { domain });
      return { source: row, deduplicated: false };
    },
    list: () => repos.registry.list(),
    async approved() { return (await repos.registry.list()).filter((s) => s.approval_status === 'approved' && s.enabled); },
    async review(id, decision, actor, reason = null) {
      const source = await repos.registry.byId(id); if (!source) throw err.notFound('trusted source');
      if (!['approved','rejected','disabled'].includes(decision)) throw err.validation('invalid source review decision');
      const patch = { approval_status: decision, enabled: decision === 'approved', approved_by: decision === 'approved' ? actor : null, approved_at: decision === 'approved' ? now().toISOString() : null, disabled_reason: decision === 'disabled' || decision === 'rejected' ? cleanText(reason, 'reason', 1000) : null };
      const updated = await repos.registry.update(id, patch);
      await log('trusted_source', id, decision, actor, 'ok', { reason: patch.disabled_reason });
      return updated;
    },
    async revalidate(id, actor) {
      const source = await repos.registry.byId(id); if (!source) throw err.notFound('trusted source');
      if (!fetcher) throw err.disabled('source revalidation fetcher is unavailable');
      const result = await fetcher.fetchText(`https://${source.domain}/`, { allowedDomains: new Set([source.domain]) });
      const verifiedAt = now().toISOString();
      if (result.ok) await repos.registry.update(id, { last_verified_at: verifiedAt });
      await log('trusted_source', id, 'revalidate', actor, result.ok ? 'reachable' : 'unavailable', { status: result.status, approval_status: source.approval_status });
      return { source: await repos.registry.byId(id), reachability: result.ok ? 'reachable' : 'unavailable', http_status: result.status ?? null };
    },
  };

  const analytics = {
    preview: (input) => previewAnalyticsCsv(input, { maxBytes: maxCsvBytes }),
    async stageImport(input, actor) {
      const preview = previewAnalyticsCsv(input, { maxBytes: maxCsvBytes });
      if (preview.rejected_rows && input.accept_valid_rows !== true) throw err.validation('CSV contains invalid rows; review the preview and set accept_valid_rows=true to import valid rows only');
      return store.insert('analytics_import_batches', {
        provider: preview.provider, property_id: preview.property_id, date_from: preview.date_from,
        date_to: preview.date_to, extracted_at: now().toISOString(), file_hash: preview.file_hash,
        uploaded_by: actor, row_count: preview.row_count, accepted_rows: preview.accepted_rows,
        rejected_rows: preview.rejected_rows, status: 'processing', normalized_rows: preview.rows,
        error_report: preview.errors,
      });
    },
    async processImport(batchId, actor = 'worker') {
      const batch = await store.get('analytics_import_batches', batchId);
      if (!batch) throw err.notFound('analytics import batch');
      if (batch.status === 'completed' || batch.status === 'partial') return { batch, metric_count: await store.count('analytics_metrics', { where: [['import_batch_id','eq',batchId]] }), deduplicated: true };
      let metricCount = 0;
      for (let rowIndex = 0; rowIndex < batch.normalized_rows.length; rowIndex += 1) {
        const row = batch.normalized_rows[rowIndex];
        for (const [metric_name, metric] of Object.entries(row.metrics)) {
          const inserted = await store.insertIfAbsent('analytics_metrics', {
            provider: batch.provider, property_id: batch.property_id,
            import_batch_id: batch.id, metric_name, metric_value: metric.value,
            metric_unit: metric.unit, dimensions: row.dimensions, reporting_date: row.date,
            evidence_reference: `import:${batch.id}:${row.line}`,
          }, ['import_batch_id','metric_name','reporting_date','dimensions']);
          if (inserted.inserted) metricCount += 1;
        }
      }
      const status = batch.rejected_rows ? 'partial' : 'completed';
      const complete = await store.update('analytics_import_batches', batch.id, { status });
      await log('analytics_import_batch', batch.id, 'import', actor, status, { provider: batch.provider, rows: batch.row_count, accepted_rows: batch.accepted_rows, rejected_rows: batch.rejected_rows, metric_count: metricCount });
      return { batch: complete, metric_count: metricCount };
    },
    async listBatches() { return store.select('analytics_import_batches', { orderBy: [['created_at','desc']] }); },
    async listMetrics({ provider = null, page = 1, per_page = 20 } = {}) {
      const where = provider ? [['provider','eq',provider]] : [];
      const all = await store.select('analytics_metrics', { where, orderBy: [['reporting_date','desc']] });
      const size = Math.min(100, Math.max(1, Number(per_page) || 20)); const p = Math.max(1, Number(page) || 1);
      return { data: all.slice((p - 1) * size, p * size), pagination: { page: p, per_page: size, total: all.length } };
    },
  };

  const providers = {
    async list() {
      let rows = await store.select('discovery_providers', { orderBy: [['provider_id','asc']] });
      if (!rows.some((row) => row.provider_id === 'manual')) {
        await store.insert('discovery_providers', {
          provider_id: 'manual', provider_name: 'Manual Evidence Entry',
          capabilities: ['brand_mentions','unlinked_mentions','broken_links','resource_pages','editorial_publications','research_references'],
          configuration_schema: {}, authentication_mode: 'none', rate_limit: null, timeout_ms: 0,
          health_check_spec: { mode: 'local' }, result_normalizer: 'phase06-v1', error_classifier: 'default',
          status: 'enabled', health_status: 'healthy', discovery_methods: ['manual'],
        });
        rows = await store.select('discovery_providers', { orderBy: [['provider_id','asc']] });
      }
      return rows;
    },
    async register(input, actor) {
      const id = cleanText(input.provider_id, 'provider_id', 100).toLowerCase();
      if (!Array.isArray(input.capabilities) || !input.capabilities.length) throw err.validation('capabilities must be a non-empty array');
      const row = await store.insertIfAbsent('discovery_providers', {
        provider_id: id, provider_name: cleanText(input.provider_name,'provider_name',200),
        capabilities: [...new Set(input.capabilities.map((v) => cleanText(v,'capability',100)))],
        configuration_schema: input.configuration_schema || {}, authentication_mode: input.authentication_mode || 'none',
        rate_limit: input.rate_limit ?? null, timeout_ms: Number(input.timeout_ms) || 1000,
        health_check_spec: input.health_check_spec || {}, result_normalizer: input.result_normalizer || 'phase06-v1',
        error_classifier: input.error_classifier || 'default',
        status: 'disabled', health_status: 'unknown', discovery_methods: input.discovery_methods || ['manual'],
      }, ['tenant_id','provider_id']);
      await log('discovery_provider', row.row.id, 'register', actor, 'disabled', {});
      return row.row;
    },
    async setStatus(id, status, actor) {
      if (!['enabled','disabled'].includes(status)) throw err.validation('status must be enabled or disabled');
      const rows = await store.select('discovery_providers', { where: [['provider_id','eq',id]], limit: 1 });
      if (!rows[0]) throw err.notFound('discovery provider');
      const updated = await store.update('discovery_providers', rows[0].id, { status });
      await log('discovery_provider', updated.id, status, actor, 'ok'); return updated;
    },
    async query(id, request, actor) {
      const registry = await this.list(); const provider = registry.find((row) => row.provider_id === id);
      if (!provider || provider.status !== 'enabled') throw err.disabled('discovery provider is disabled or unavailable');
      const adapter = providerAdapters[id];
      if (!adapter || typeof adapter.search !== 'function') throw err.disabled('no approved provider adapter is configured');
      object(request, 'provider request');
      const timeoutMs = Math.max(1, Math.min(Number(provider.timeout_ms) || 1000, 60_000));
      let timer;
      try {
        const raw = await Promise.race([
          adapter.search(request),
          new Promise((_, reject) => { timer = setTimeout(() => reject(err.disabled('discovery provider timed out')), timeoutMs); }),
        ]);
        if (!Array.isArray(raw)) throw err.validation('provider response must be an array');
        const normalized = raw.map((item) => {
          object(item, 'provider result');
          if (!CANDIDATE_TYPES.has(item.candidate_type)) throw err.validation('provider returned unsupported candidate type');
          return { ...item, discovery_provider: id, discovery_method: item.discovery_method || 'api' };
        });
        await log('discovery_provider', provider.id, 'query', actor, 'ok', { result_count: normalized.length });
        return normalized;
      } catch (error) {
        await log('discovery_provider', provider.id, 'query', actor, 'failed', { code: error.code || 'PROVIDER_ERROR' });
        throw error;
      } finally { if (timer) clearTimeout(timer); }
    },
  };

  const candidates = {
    async create(input, actor, evidence = null) {
      if (!store.inTransaction) return store.transaction((tx) => {
        const txAudit = (entityType, entityId, action, auditActor, result, details = {}) => tx.insert('audit_logs', {
          entity_type: entityType, entity_id: String(entityId), action, actor: auditActor, result, details,
        });
        return createPhase06Services({ store: tx, repos, audit: txAudit, fetcher, providerAdapters, maxCsvBytes, now }).candidates.create(input, actor, evidence);
      });
      if (!CANDIDATE_TYPES.has(input.candidate_type)) throw err.validation('unsupported candidate_type');
      const sourceUrl = canonicalUrl(input.source_url, 'source_url');
      const targetUrl = input.target_url ? canonicalUrl(input.target_url, 'target_url') : null;
      const provider = cleanText(input.discovery_provider || 'manual','discovery_provider',100);
      const availableProviders = await providers.list();
      const p = availableProviders.find((x) => x.provider_id === provider);
      if (provider !== 'manual' && (!p || p.status !== 'enabled')) throw err.disabled('discovery provider is disabled or unavailable');
      const observationHash = input.raw_observation_hash || HASH(JSON.stringify({ sourceUrl, targetUrl, type: input.candidate_type, excerpt: evidence?.exact_excerpt || '' }));
      if (!/^[a-f0-9]{64}$/.test(observationHash)) throw err.validation('raw_observation_hash must be sha256 hex');
      const key = HASH(JSON.stringify([new URL(sourceUrl).hostname, input.candidate_type, targetUrl, observationHash]));
      const existing = await store.select('discovery_candidates', { where: [['dedupe_key','eq',key]], limit: 1 });
      if (existing[0]) return { candidate: existing[0], deduplicated: true };
      const candidate = await store.insert('discovery_candidates', {
        candidate_type: input.candidate_type, brand_or_product: cleanText(input.brand_or_product || 'BRIGHT AI','brand_or_product',200),
        source_url: sourceUrl, target_url: targetUrl, canonical_source_url: sourceUrl,
        publisher: input.publisher || null, title: input.title || null,
        discovery_provider: provider, discovery_method: input.discovery_method || 'manual',
        discovered_at: now().toISOString(), evidence_reference: null, raw_observation_hash: observationHash,
        confidence_class: input.confidence_class || 'OBSERVED', status: 'discovered', reviewer: null,
        reviewed_at: null, rejection_reason: null, metadata: input.metadata || {}, dedupe_key: key,
      });
      let evidenceRow = null;
      if (evidence) evidenceRow = await savePhaseEvidence(store, candidate.id, 'discovery_candidate', evidence, actor, now);
      if (evidenceRow) await store.update('discovery_candidates', candidate.id, { evidence_reference: evidenceRow.evidence_id });
      await log('discovery_candidate', candidate.id, 'discover', actor, 'discovered', { candidate_type: candidate.candidate_type, has_evidence: Boolean(evidenceRow) });
      return { candidate: await store.get('discovery_candidates', candidate.id), evidence: evidenceRow, deduplicated: false };
    },
    async list({ status = null, candidate_type = null, page = 1, per_page = 20 } = {}) {
      const where = []; if (status) where.push(['status','eq',status]); if (candidate_type) where.push(['candidate_type','eq',candidate_type]);
      const all = await store.select('discovery_candidates', { where, orderBy: [['discovered_at','desc']] });
      const size = Math.min(100, Math.max(1, Number(per_page) || 20)); const p = Math.max(1, Number(page) || 1);
      return { data: all.slice((p - 1) * size, p * size), pagination: { page: p, per_page: size, total: all.length } };
    },
    async review(id, status, actor, reason = null) {
      if (!['qualified','review','approved','rejected','disqualified'].includes(status)) throw err.validation('invalid candidate review status');
      const row = await store.get('discovery_candidates', id); if (!row) throw err.notFound('discovery candidate');
      const allowed = {
        discovered: ['qualified','review','approved','rejected','disqualified'],
        enriched: ['qualified','review','approved','rejected','disqualified'],
        qualified: ['review','approved','rejected','disqualified'],
        review: ['qualified','approved','rejected','disqualified'],
        approved: ['qualified','review'], rejected: [], disqualified: [], duplicate: [],
      };
      if (row.promoted_opportunity_id) throw err.conflict('promoted candidates cannot be reopened or reclassified');
      if (!(allowed[row.status] || []).includes(status)) throw err.conflict(`illegal candidate transition ${row.status} -> ${status}`);
      if (row.status === 'approved' && (typeof reason !== 'string' || reason.trim().length < 8)) throw err.validation('reopening an approved candidate requires an explicit reason of at least 8 characters');
      if (['rejected','disqualified'].includes(status) && !String(reason || '').trim()) throw err.validation('reason is required');
      if (status === 'approved') {
        const evidence = await store.select('phase06_evidence', { where: [['related_type','eq','discovery_candidate'],['related_id','eq',id]], limit: 1 });
        if (!evidence.length) throw err.validation('candidate requires attached evidence before approval');
      }
      const updated = await store.update('discovery_candidates', id, { status, reviewer: actor, reviewed_at: now().toISOString(), rejection_reason: reason || null });
      await log('discovery_candidate', id, row.status === 'approved' ? 'reopen' : 'review', actor, status, { reason: reason || null, from: row.status }); return updated;
    },
    async promote(id, actor) {
      if (!store.inTransaction) return store.transaction((tx) => {
        const txAudit = (entityType, entityId, action, auditActor, result, details = {}) => tx.insert('audit_logs', {
          entity_type: entityType, entity_id: String(entityId), action, actor: auditActor, result, details,
        });
        return createPhase06Services({ store: tx, repos, audit: txAudit, fetcher, providerAdapters, maxCsvBytes, now }).candidates.promote(id, actor);
      });
      const candidate = await store.get('discovery_candidates', id);
      if (!candidate) throw err.notFound('discovery candidate');
      if (candidate.promoted_opportunity_id) return { promoted: true, deduplicated: true, opportunity: await store.get('opportunities', candidate.promoted_opportunity_id) };
      if (candidate.status !== 'approved') return { promoted: false, reason: 'candidate_requires_reviewer_approval' };
      if (!candidate.publisher || !candidate.target_url) return { promoted: false, reason: 'publisher_and_valid_target_url_required' };
      const evidence = await store.select('phase06_evidence', { where: [['related_type','eq','discovery_candidate'],['related_id','eq',id]], limit: 1 });
      if (!evidence.length) return { promoted: false, reason: 'candidate_evidence_required' };
      const typeMap = { brand_mention:'unlinked_mention', unlinked_mention:'unlinked_mention', broken_link:'broken_link', resource_page:'resource_page', editorial_publication:'guest_article', research_reference:'digital_pr' };
      const type = typeMap[candidate.candidate_type];
      const promoted = await store.insertIfAbsent('opportunities', {
        type, domain: new URL(candidate.source_url).hostname, target_page_url: candidate.source_url,
        title: candidate.title || candidate.publisher, contact_name: null, contact_email: null, contact_form_url: null,
        relevance: null, authority_estimate: null, editorial_fit: null, research_article_id: null,
        suggested_anchor: null, suggested_target_url: candidate.target_url, notes: `Promoted from discovery candidate ${id}; no backlink status implied.`,
        score: 0, grade: 'INSUFFICIENT_DATA', score_factors: [], score_model_version: 'opportunity-score/2.0.0', score_state: 'INSUFFICIENT_DATA',
        status: 'discovered', rejection_reason: null, approved_by: null, approved_at: null,
      }, ['type','target_page_url']);
      const opportunity = promoted.row;
      if (!promoted.inserted) return { promoted:false, reason:'matching_opportunity_already_exists', opportunity };
      await store.update('discovery_candidates', id, { promoted_opportunity_id: opportunity.id, promoted_by: actor, promoted_at: now().toISOString() });
      await log('discovery_candidate', id, 'promote', actor, 'promoted', { opportunity_id: opportunity.id, mapping: typeMap[candidate.candidate_type] });
      await log('opportunity', opportunity.id, 'candidate_promotion', actor, 'discovered', { candidate_id: id, evidence_reference: evidence[0].evidence_id });
      return { promoted: true, deduplicated: false, opportunity: await store.get('opportunities', opportunity.id), candidate_id: id, evidence_reference: evidence[0].evidence_id };
    },
    async normalize(id, actor) {
      const row = await store.get('discovery_candidates', id); if (!row) throw err.notFound('discovery candidate');
      if (row.status === 'approved' || row.promoted_opportunity_id) throw err.conflict('approved or promoted candidates cannot be normalized into another lifecycle state');
      const source = canonicalUrl(row.source_url,'source_url');
      const target = row.target_url ? canonicalUrl(row.target_url,'target_url') : null;
      const key = HASH(JSON.stringify([new URL(source).hostname,row.candidate_type,target,row.raw_observation_hash]));
      const peers = await store.select('discovery_candidates',{where:[['dedupe_key','eq',key]]});
      const duplicate = peers.find((peer) => peer.id !== row.id);
      const updated = await store.update('discovery_candidates',id, duplicate
        ? { status:'duplicate', metadata:{...row.metadata,duplicate_of:duplicate.id} }
        : { source_url:source,target_url:target,canonical_source_url:source,dedupe_key:key,status:row.status==='discovered'?'enriched':row.status });
      await log('discovery_candidate',id,'normalize',actor,duplicate?'duplicate':'normalized',{});
      return updated;
    },
  };

  const aeo = {
    async create(input, actor) {
      const resultStatus = cleanText(input.result_status,'result_status',40);
      if (!['mentioned','cited','cited_product_page','not_mentioned','unavailable','not_measured'].includes(resultStatus)) throw err.validation('invalid result_status');
      const citedUrl = input.cited_url ? canonicalUrl(input.cited_url,'cited_url') : null;
      if (['cited','cited_product_page'].includes(resultStatus) && !citedUrl) throw err.validation('cited_url is required when citation is recorded');
      const row = await store.insert('aeo_observations', {
        engine: cleanText(input.engine,'engine',120), query: cleanText(input.query,'query',2000),
        country: input.country || 'unknown', language: input.language || 'und', locale: input.locale || null,
        captured_at: input.captured_at ? validTimestamp(input.captured_at, 'captured_at') : now().toISOString(),
        access_mode: ['manual','anonymous','authenticated','api'].includes(input.access_mode || 'manual') ? (input.access_mode || 'manual') : (() => { throw err.validation('invalid access_mode'); })(), result_status: resultStatus,
        brand_mentioned: Boolean(input.brand_mentioned), product_mentioned: input.product_mentioned || null,
        citation_present: Boolean(citedUrl), cited_url: citedUrl, cited_domain: citedUrl ? new URL(citedUrl).hostname : null,
        answer_excerpt: input.answer_excerpt || null, evidence_record_id: null,
        measurement_method: cleanText(input.measurement_method || 'manual_capture','measurement_method',200),
        measurement_version: cleanText(input.measurement_version || '1.0.0','measurement_version',100), actor,
      });
      const evidence = input.evidence ? await savePhaseEvidence(store, row.id, 'aeo_observation', input.evidence, actor, now) : null;
      if (evidence) await store.update('aeo_observations', row.id, { evidence_record_id: evidence.evidence_id });
      await log('aeo_observation', row.id, 'record', actor, resultStatus, { engine: row.engine });
      return { observation: await store.get('aeo_observations', row.id), evidence };
    },
    async list(filters = {}) {
      const where = []; for (const key of ['engine','country','language','product_mentioned','result_status']) if (filters[key]) where.push([key,'eq',filters[key]]);
      if (filters.from) where.push(['captured_at','gte',dateOnly(filters.from,'from')]);
      if (filters.to) where.push(['captured_at','lte',`${dateOnly(filters.to,'to')}T23:59:59.999Z`]);
      const rows = await store.select('aeo_observations', { where, orderBy: [['captured_at','desc']] });
      const size = Math.min(100, Math.max(1, Number(filters.per_page)||20)); const page = Math.max(1, Number(filters.page)||1);
      return { data: rows.slice((page-1)*size,page*size), pagination: { page, per_page:size, total:rows.length } };
    },
  };

  return { sources, analytics, providers, candidates, aeo };
}

async function savePhaseEvidence(store, relatedId, relatedType, input, actor, now) {
  const source = canonicalUrl(input.source_url,'evidence.source_url');
  const canonical = canonicalUrl(input.canonical_url || source,'evidence.canonical_url');
  const excerpt = cleanText(input.exact_excerpt,'evidence.exact_excerpt',4000);
  const capturedAt = input.captured_at ? validTimestamp(input.captured_at, 'evidence.captured_at') : now().toISOString();
  const evidenceId = `ev_${randomUUID()}`;
  const record = {
    evidence_id:evidenceId, tenant_id:store.tenantId, source_url:source, canonical_url:canonical,
    captured_at:capturedAt, content_fingerprint:HASH(excerpt), evidence_type:input.evidence_type || 'OPERATOR_NOTE',
    exact_excerpt:excerpt, evidence_class:input.evidence_class || 'OPERATOR_ESTIMATE',
    extracted_value:input.extracted_value ?? null, verified_value:input.verified_value ?? null,
    verification_method:input.verification_method || 'manual_capture', verification_version:input.verification_version || '1.0.0',
    verification_result:input.verification_result || 'partial', actor,
    related_type:relatedType, related_id:relatedId, contract_version:'evidence/1.0.0',
  };
  const { createEvidenceRecord, assertEvidenceIntegrity } = await import('../core/evidence.mjs');
  const valid = createEvidenceRecord(record); assertEvidenceIntegrity(valid);
  return store.insert('phase06_evidence', valid);
}

function validTimestamp(value, field) {
  const parsed = new Date(value);
  if (typeof value !== 'string' || !Number.isFinite(parsed.valueOf())) throw err.validation(`${field} must be a valid timestamp`);
  return parsed.toISOString();
}
