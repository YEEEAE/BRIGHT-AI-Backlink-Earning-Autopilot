// Content Brief Engine (P08 §2). Tenant-scoped editorial briefs with explicit
// state transitions, reviewer identity and audit history. Unknown search
// metrics stay unknown: any supplied metric must carry source provenance.
import { err } from '../core/errors.mjs';
import { httpsUrl } from '../core/schema.mjs';
import {
  BRIEF_STATUSES, BRIEF_TRANSITIONS, SEARCH_INTENTS, CONTENT_FORMATS, TARGET_PRODUCTS,
  BRIEF_OUTLINE_SECTIONS,
} from './constants.mjs';
import { assertActorPermission } from './authority.mjs';

const METRIC_KEYS = ['search_volume', 'keyword_difficulty', 'audience_size'];
const CANONICAL_PATH = /^\/research\/([a-z0-9]+(?:-[a-z0-9]+)*)\/$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function reqText(input, field, max) {
  const v = input?.[field];
  if (typeof v !== 'string' || !v.trim()) throw err.validation(`${field} is required`);
  const trimmed = v.trim();
  if (trimmed.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return trimmed;
}

function optText(input, field, max) {
  const v = input?.[field];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw err.validation(`${field} must be a string`);
  const trimmed = v.trim();
  if (trimmed.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return trimmed;
}

function textList(input, field, { maxItems = 50, maxLen = 1000 } = {}) {
  const v = input?.[field];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw err.validation(`${field} must be an array`);
  if (v.length > maxItems) throw err.validation(`${field} exceeds ${maxItems} items`);
  return v.map((item, i) => {
    if (typeof item !== 'string' || !item.trim()) throw err.validation(`${field}[${i}] must be a non-empty string`);
    const trimmed = item.trim();
    if (trimmed.length > maxLen) throw err.validation(`${field}[${i}] exceeds ${maxLen} chars`);
    return trimmed;
  });
}

function isoDate(value, field) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw err.validation(`${field} must be a valid ISO timestamp`);
  }
  return new Date(value).toISOString();
}

export function siteOriginUrl(siteOrigin) {
  const url = httpsUrl(String(siteOrigin || ''), 'siteOrigin');
  if (url.search || url.hash) throw err.validation('siteOrigin must not contain query or fragment');
  return url;
}

// Approved internal-link policy: only configured tenant links whose path is a
// safe relative path on the configured site origin are accepted.
export function approvedInternalLinks(config) {
  const origin = siteOriginUrl(config.siteOrigin);
  const entries = Array.isArray(config.internalLinks) ? config.internalLinks : [];
  const approved = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const path = typeof entry.path === 'string' ? entry.path : '';
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    if (!label || !path.startsWith('/') || path.startsWith('//') || path.includes('..') || /[?#]/.test(path)) continue;
    let resolved;
    try { resolved = new URL(path, origin); } catch { continue; }
    if (resolved.origin !== origin.origin) continue;
    if (!/^\/[A-Za-z0-9\-._~/]*$/.test(path)) continue;
    approved.set(path, {
      path, label,
      keywords: Array.isArray(entry.keywords) ? entry.keywords.map((k) => String(k).toLowerCase()) : [],
    });
  }
  return approved;
}

export function validateProposedCanonical(raw, { siteOrigin }) {
  const url = httpsUrl(String(raw || ''), 'proposed_canonical');
  const origin = siteOriginUrl(siteOrigin);
  if (url.origin !== origin.origin) {
    throw err.validation('proposed_canonical must share the configured site origin');
  }
  if (url.search || url.hash) throw err.validation('proposed_canonical must not contain query or fragment');
  const match = url.pathname.match(CANONICAL_PATH);
  if (!match) {
    throw err.validation('proposed_canonical must be an approved /research/<slug>/ destination');
  }
  return { canonical: url.href, slug: match[1] };
}

function normalizeOutline(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw err.validation('proposed_outline must be an array');
  if (value.length > 50) throw err.validation('proposed_outline exceeds 50 items');
  return value.map((item, i) => {
    if (typeof item === 'string') {
      const heading = item.trim();
      if (!heading) throw err.validation(`proposed_outline[${i}] must be a non-empty string`);
      if (heading.length > 200) throw err.validation(`proposed_outline[${i}] exceeds 200 chars`);
      return { heading, section: null };
    }
    if (!isPlainObject(item)) throw err.validation(`proposed_outline[${i}] must be a string or object`);
    const heading = reqText(item, 'heading', 200);
    const section = item.section ?? null;
    if (section !== null && !BRIEF_OUTLINE_SECTIONS.includes(section)) {
      throw err.validation(`proposed_outline[${i}].section must be one of ${BRIEF_OUTLINE_SECTIONS.join(', ')}`);
    }
    return { heading, section };
  });
}

function normalizeProviderMetric(value, field) {
  if (!isPlainObject(value)) throw err.validation(`${field} must be an object`);
  const provider = reqText(value, 'provider', 200);
  const metric_definition = reqText(value, 'metric_definition', 1000);
  const extracted_at = isoDate(value.extracted_at, `${field}.extracted_at`);
  const sourceProperty = optText(value, 'source_property', 300) || optText(value, 'property', 300);
  if (!sourceProperty) throw err.validation(`${field}.source_property is required`);
  return { provider, metric_definition, extracted_at, source_property: sourceProperty };
}

function normalizeRequiredClaims(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw err.validation('required_claims must be an array');
  if (value.length > 100) throw err.validation('required_claims exceeds 100 items');
  return value.map((item, i) => {
    if (typeof item === 'string') {
      const text = item.trim();
      if (!text) throw err.validation(`required_claims[${i}] must be a non-empty string`);
      if (text.length > 1000) throw err.validation(`required_claims[${i}] exceeds 1000 chars`);
      return { text };
    }
    if (!isPlainObject(item)) throw err.validation(`required_claims[${i}] must be a string or object`);
    const text = reqText(item, 'text', 1000);
    const entry = { text };
    if (item.evidence_id !== undefined && item.evidence_id !== null) {
      entry.evidence_id = reqText(item, 'evidence_id', 200);
    }
    if (item.provider_metric !== undefined && item.provider_metric !== null) {
      if (!entry.evidence_id) {
        throw err.validation(`required_claims[${i}].provider_metric requires evidence_id`);
      }
      entry.provider_metric = normalizeProviderMetric(item.provider_metric, `required_claims[${i}].provider_metric`);
    }
    return entry;
  });
}

// Metric estimates are accepted ONLY with explicit provenance. Bare numbers
// (search volume, difficulty, audience size) are rejected as unsupported.
function normalizeMetricEvidence(value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw err.validation('metric_evidence must be an object');
  const out = {};
  for (const [key, metric] of Object.entries(value)) {
    if (!METRIC_KEYS.includes(key)) {
      throw err.validation(`metric_evidence.${key} is not supported; allowed: ${METRIC_KEYS.join(', ')}`);
    }
    if (!isPlainObject(metric)) throw err.validation(`metric_evidence.${key} must be an object`);
    if (typeof metric.value !== 'number' || !Number.isFinite(metric.value) || metric.value < 0) {
      throw err.validation(`metric_evidence.${key}.value must be a finite non-negative number`);
    }
    const source_url = httpsUrl(reqText(metric, 'source_url', 2000), `metric_evidence.${key}.source_url`).href;
    const captured_at = isoDate(metric.captured_at, `metric_evidence.${key}.captured_at`);
    out[key] = {
      value: metric.value,
      source_url,
      captured_at,
      provider: optText(metric, 'provider', 200),
    };
  }
  return out;
}

export function validateBriefInput(input, config) {
  if (!isPlainObject(input)) throw err.validation('brief payload must be an object');
  const topicId = reqText(input, 'topic_id', 100);
  const title = reqText(input, 'title', 300);
  const primary_subject = reqText(input, 'primary_subject', 500);
  const search_intent = reqText(input, 'search_intent', 60);
  if (!SEARCH_INTENTS.includes(search_intent)) {
    throw err.validation(`search_intent must be one of ${SEARCH_INTENTS.join(', ')}`);
  }
  const intended_audience = reqText(input, 'intended_audience', 500);
  const user_problem = reqText(input, 'user_problem', 2000);
  const content_format = reqText(input, 'content_format', 60);
  if (!CONTENT_FORMATS.includes(content_format)) {
    throw err.validation(`content_format must be one of ${CONTENT_FORMATS.join(', ')}`);
  }
  const language = (optText(input, 'language', 10) || 'ar');
  if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(language)) throw err.validation('language must be a BCP-47 code like ar or en-US');
  const geographic_scope = optText(input, 'geographic_scope', 200);

  const rawProducts = input.target_products ?? [];
  if (!Array.isArray(rawProducts)) throw err.validation('target_products must be an array');
  const target_products = [...new Set(rawProducts.map((p, i) => {
    if (typeof p !== 'string' || !p.trim()) throw err.validation(`target_products[${i}] must be a non-empty string`);
    const key = p.trim().toLowerCase();
    if (!TARGET_PRODUCTS.includes(key)) {
      throw err.validation(`target_products[${i}] must be one of ${TARGET_PRODUCTS.join(', ')}`);
    }
    return key;
  }))];

  const { canonical, slug } = validateProposedCanonical(input.proposed_canonical, config);
  const meta_description = optText(input, 'meta_description', 300);
  const primary_keyword = optText(input, 'primary_keyword', 200);
  const secondary_keywords = textList(input, 'secondary_keywords', { maxItems: 30, maxLen: 200 });
  const proposed_outline = normalizeOutline(input.proposed_outline);
  const required_evidence = textList(input, 'required_evidence', { maxItems: 50, maxLen: 1000 });
  const required_claims = normalizeRequiredClaims(input.required_claims);

  const approvedPaths = approvedInternalLinks(config);
  const rawLinkCandidates = textList(input, 'internal_link_candidates', { maxItems: 30, maxLen: 500 });
  const internal_link_candidates = [];
  for (let i = 0; i < rawLinkCandidates.length; i += 1) {
    const candidate = rawLinkCandidates[i];
    if (!approvedPaths.has(candidate)) {
      throw err.validation(`internal_link_candidates[${i}] is not an approved configured internal link path`);
    }
    internal_link_candidates.push(candidate);
  }

  const editorial_requirements = textList(input, 'editorial_requirements', { maxItems: 50, maxLen: 1000 });
  const content_risks = textList(input, 'content_risks', { maxItems: 50, maxLen: 1000 });
  const exclusions = textList(input, 'exclusions', { maxItems: 50, maxLen: 1000 });
  const metric_evidence = normalizeMetricEvidence(input.metric_evidence);

  const known = Object.keys(metric_evidence);
  const unknown_metrics = METRIC_KEYS.filter((k) => !known.includes(k));

  return {
    brief: {
      topic_id: topicId,
      title,
      primary_subject,
      search_intent,
      intended_audience,
      user_problem,
      content_format,
      language,
      geographic_scope,
      target_products,
      proposed_canonical: canonical,
      meta_description,
      primary_keyword,
      secondary_keywords,
      proposed_outline,
      required_evidence,
      required_claims,
      internal_link_candidates,
      editorial_requirements,
      content_risks,
      exclusions,
      metric_evidence,
      status: 'draft',
    },
    slug,
    unknown_metrics,
  };
}

export function createBriefService({
  store, repos, config, now = () => new Date(), log, transaction = null, txService = null,
}) {
  const audit = log || (async () => {});
  const runAtomic = (fn) => {
    if (store.inTransaction || !transaction || !txService) return fn();
    return transaction((txCtx) => fn(txService(txCtx)));
  };

  async function byId(id) {
    const brief = await store.get('research_content_briefs', id);
    if (!brief) throw err.notFound('content brief');
    return brief;
  }

  async function create(input, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).create(input, options));
    }
    const { actor, role = null } = options;
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    await assertActorPermission(store, { actor, role, permission: 'content_brief:create' });
    const { brief, unknown_metrics } = validateBriefInput(input, config);
    const topic = await repos.topics.byId(brief.topic_id);
    if (!topic) throw err.validation('content brief topic does not exist');
    const row = await store.insert('research_content_briefs', {
      ...brief,
      created_by: actor,
      reviewed_by: null,
      reviewed_at: null,
      review_reason: null,
    });
    await audit('content_brief', row.id, 'create', actor, 'ok', {
      topic_id: brief.topic_id, content_format: brief.content_format,
      proposed_canonical: brief.proposed_canonical,
    });
    return { ...row, unknown_metrics };
  }

  async function transition(id, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).transition(id, options));
    }
    const { decision, actor, role = null, reason = null } = options;
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
    if (!['submit_review', 'approved', 'rejected'].includes(decision)) {
      throw err.validation('decision must be submit_review, approved or rejected');
    }
    const permission = decision === 'submit_review' ? 'content_brief:submit_review' : 'content_brief:review';
    await assertActorPermission(store, { actor, role, permission });
    const brief = await byId(id);
    if (decision === 'submit_review') {
      if (!BRIEF_TRANSITIONS[brief.status]?.includes('in_review')) {
        throw err.conflict(`illegal brief transition ${brief.status} -> in_review`);
      }
      const updated = await store.update('research_content_briefs', id, { status: 'in_review' });
      await audit('content_brief', id, 'submit_review', actor, 'ok', { from: brief.status });
      return updated;
    }
    if (!['approved', 'rejected'].includes(decision)) {
      throw err.validation('decision must be submit_review, approved or rejected');
    }
    if (!BRIEF_TRANSITIONS[brief.status]?.includes(decision)) {
      throw err.conflict(`illegal brief transition ${brief.status} -> ${decision}`);
    }
    const cleanReason = typeof reason === 'string' ? reason.trim() : '';
    if (decision === 'rejected' && cleanReason.length < 4) {
      throw err.validation('rejection requires a reason of at least 4 characters');
    }
    if (decision === 'approved') {
      // Re-validate completeness before approval so a malformed brief cannot
      // become an approved generation input.
      validateBriefInput(brief, config);
    }
    const updated = await store.update('research_content_briefs', id, {
      status: decision,
      reviewed_by: actor,
      reviewed_at: now().toISOString(),
      review_reason: cleanReason || null,
    });
    await audit('content_brief', id, decision, actor, 'ok', { from: brief.status, reason: cleanReason || null });
    return updated;
  }

  async function list({ status = null, page = 1, per_page = 20 } = {}) {
    const size = Math.min(100, Math.max(1, Number(per_page) || 20));
    const currentPage = Math.max(1, Number(page) || 1);
    const where = status ? [['status', 'eq', status]] : [];
    if (status && !BRIEF_STATUSES.includes(status)) throw err.validation('invalid brief status filter');
    const total = await store.count('research_content_briefs', { where });
    const rows = await store.select('research_content_briefs', {
      where, orderBy: [['created_at', 'desc'], ['id', 'desc']],
      limit: size, offset: (currentPage - 1) * size,
    });
    return { data: rows, pagination: { page: currentPage, per_page: size, total } };
  }

  return { create, transition, byId, list };
}
