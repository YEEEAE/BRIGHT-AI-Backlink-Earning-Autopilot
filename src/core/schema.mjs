// Schema validation with zero dependencies (Zod-equivalent contract surface).
// Standalone contract surface; maps 1:1 onto Zod schemas if a host adopts it.
import { err } from './errors.mjs';

export const STATISTIC_STATUSES = [
  'DISCOVERED', 'EXTRACTED', 'PENDING_VERIFICATION', 'VERIFIED',
  'NEEDS_HUMAN_REVIEW', 'REJECTED', 'STALE', 'SOURCE_UNAVAILABLE',
  'APPROVED_FOR_PUBLICATION',
];
export const SOURCE_TYPES = [
  'government', 'university', 'academic', 'peer_reviewed', 'research_institute',
  'industry_association', 'corporate_report', 'primary_survey', 'technical_benchmark',
];

// Legal status transitions. APPROVED is reachable only from VERIFIED, and the
// service layer additionally requires an authorized human reviewer.
export const TRANSITIONS = {
  DISCOVERED: ['EXTRACTED', 'PENDING_VERIFICATION', 'REJECTED'],
  EXTRACTED: ['PENDING_VERIFICATION', 'REJECTED'],
  PENDING_VERIFICATION: ['VERIFIED', 'NEEDS_HUMAN_REVIEW', 'REJECTED', 'SOURCE_UNAVAILABLE'],
  VERIFIED: ['APPROVED_FOR_PUBLICATION', 'NEEDS_HUMAN_REVIEW', 'REJECTED', 'STALE', 'SOURCE_UNAVAILABLE'],
  NEEDS_HUMAN_REVIEW: ['VERIFIED', 'REJECTED', 'PENDING_VERIFICATION'],
  APPROVED_FOR_PUBLICATION: ['STALE', 'SOURCE_UNAVAILABLE', 'NEEDS_HUMAN_REVIEW'],
  STALE: ['PENDING_VERIFICATION', 'NEEDS_HUMAN_REVIEW', 'REJECTED'],
  SOURCE_UNAVAILABLE: ['PENDING_VERIFICATION', 'NEEDS_HUMAN_REVIEW', 'REJECTED'],
  REJECTED: [],
};

export function assertTransition(from, to) {
  if (!(TRANSITIONS[from] || []).includes(to)) {
    throw err.conflict(`illegal statistic transition ${from} -> ${to}`);
  }
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export function isSlug(v) { return typeof v === 'string' && SLUG.test(v) && v.length <= 120; }

function reqString(obj, field, { max = 2000 } = {}) {
  const v = obj?.[field];
  if (typeof v !== 'string' || !v.trim()) throw err.validation(`${field} is required`);
  if (v.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return v.trim();
}
function optString(obj, field, { max = 4000 } = {}) {
  const v = obj?.[field];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw err.validation(`${field} must be a string`);
  if (v.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return v.trim();
}
function optNumber(obj, field) {
  const v = obj?.[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw err.validation(`${field} must be a finite number`);
  return v;
}
function optInt(obj, field) {
  const v = optNumber(obj, field);
  if (v !== null && (!Number.isInteger(v) || v <= 0)) throw err.validation(`${field} must be a positive integer`);
  return v;
}
function optDate(obj, field) {
  const v = optString(obj, field, { max: 40 });
  if (v !== null && Number.isNaN(Date.parse(v))) throw err.validation(`${field} must be a valid date`);
  return v;
}
export function httpsUrl(value, field = 'url') {
  let u;
  try { u = new URL(value); } catch { throw err.validation(`${field} is not a valid URL`); }
  if (u.protocol !== 'https:') throw err.validation(`${field} must use https`);
  if (u.username || u.password) throw err.validation(`${field} must not embed credentials`);
  return u;
}

export function validateTopic(input) {
  const slug = reqString(input, 'slug', { max: 120 });
  if (!isSlug(slug)) throw err.validation('slug must be lowercase kebab-case');
  return {
    title: reqString(input, 'title', { max: 300 }),
    slug,
    description: optString(input, 'description') || '',
    language: optString(input, 'language', { max: 10 }) || 'ar',
    geography: optString(input, 'geography', { max: 120 }),
    industry: optString(input, 'industry', { max: 120 }),
  };
}

export function validateRegistryEntry(input) {
  const domain = reqString(input, 'domain', { max: 253 }).toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw err.validation('domain is invalid');
  const sourceType = reqString(input, 'source_type', { max: 60 });
  if (!SOURCE_TYPES.includes(sourceType)) throw err.validation(`source_type must be one of ${SOURCE_TYPES.join(', ')}`);
  return {
    domain,
    publisher: reqString(input, 'publisher', { max: 300 }),
    source_type: sourceType,
    feed_url: input?.feed_url ? httpsUrl(input.feed_url, 'feed_url').href : null,
  };
}

export function validateSource(input) {
  const url = httpsUrl(reqString(input, 'source_url', { max: 2000 }), 'source_url');
  const sourceType = reqString(input, 'source_type', { max: 60 });
  if (!SOURCE_TYPES.includes(sourceType)) throw err.validation(`source_type must be one of ${SOURCE_TYPES.join(', ')}`);
  return {
    publisher: reqString(input, 'publisher', { max: 300 }),
    title: reqString(input, 'title', { max: 500 }),
    source_url: url.href,
    canonical_url: input?.canonical_url ? httpsUrl(input.canonical_url, 'canonical_url').href : url.href,
    domain: url.hostname.toLowerCase(),
    publication_date: optDate(input, 'publication_date'),
    source_type: sourceType,
  };
}

export function validateStatistic(input) {
  if (!input?.source_id) throw err.validation('source_id is required: no statistic without a traceable source');
  if (!input?.topic_id) throw err.validation('topic_id is required');
  const value = optNumber(input, 'metric_value');
  if (value === null) throw err.validation('metric_value is required');
  return {
    topic_id: reqString(input, 'topic_id', { max: 100 }),
    source_id: reqString(input, 'source_id', { max: 100 }),
    metric_name: reqString(input, 'metric_name', { max: 500 }),
    metric_value: value,
    metric_unit: reqString(input, 'metric_unit', { max: 60 }),
    metric_definition: optString(input, 'metric_definition') || '',
    population: optString(input, 'population', { max: 500 }),
    geography: optString(input, 'geography', { max: 200 }),
    sample_size: optInt(input, 'sample_size'),
    methodology: optString(input, 'methodology'),
    observation_start: optDate(input, 'observation_start'),
    observation_end: optDate(input, 'observation_end'),
    publication_date: optDate(input, 'publication_date'),
    source_excerpt: reqString(input, 'source_excerpt', { max: 4000 }),
    source_url: httpsUrl(reqString(input, 'source_url', { max: 2000 }), 'source_url').href,
  };
}

// Structured output contract for AI extraction. Unknown fields are dropped,
// every candidate must carry its own excerpt so it can be grounded in source.
export function validateExtractionOutput(input) {
  if (!input || !Array.isArray(input.statistics)) {
    throw err.validation('extraction output must be { statistics: [...] }');
  }
  if (input.statistics.length > 100) throw err.validation('extraction output exceeds 100 statistics');
  return input.statistics.map((s, i) => {
    try {
      const value = optNumber(s, 'metric_value');
      if (value === null) throw err.validation('metric_value is required');
      return {
        metric_name: reqString(s, 'metric_name', { max: 500 }),
        metric_value: value,
        metric_unit: reqString(s, 'metric_unit', { max: 60 }),
        metric_definition: optString(s, 'metric_definition') || '',
        population: optString(s, 'population', { max: 500 }),
        geography: optString(s, 'geography', { max: 200 }),
        sample_size: optInt(s, 'sample_size'),
        methodology: optString(s, 'methodology'),
        observation_start: optDate(s, 'observation_start'),
        observation_end: optDate(s, 'observation_end'),
        source_excerpt: reqString(s, 'source_excerpt', { max: 4000 }),
      };
    } catch (e) {
      throw err.validation(`statistics[${i}]: ${e.message}`);
    }
  });
}

export function pagination(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const perPage = Math.min(100, Math.max(1, Number.parseInt(query.per_page, 10) || 20));
  return { page, perPage, offset: (page - 1) * perPage };
}
export function pageResult(rows, total, { page, perPage }) {
  return { data: rows, pagination: { page, per_page: perPage, total, total_pages: Math.ceil(total / perPage) } };
}
