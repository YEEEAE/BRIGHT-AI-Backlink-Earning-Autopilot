// Claim Map (P08 §3). Every factual statement intended for publication is a
// durable, reviewable claim tied to evidence. Quantitative claims must point
// at an existing VERIFIED/APPROVED_FOR_PUBLICATION statistic; qualitative
// claims must carry real evidence; model inference and missing evidence can
// never be approved without evidence and human review.
import { err } from '../core/errors.mjs';
import { httpsUrl } from '../core/schema.mjs';
import {
  CLAIM_TYPES, CLAIM_STATUSES, CLAIM_TRANSITIONS, CLAIM_EVIDENCE_CLASSES,
  MAX_CLAIM_TEXT, MAX_EXCERPT, providerMetricProvenanceComplete,
} from './constants.mjs';
import { assertActorPermission } from './authority.mjs';

const CREATION_STATUSES = ['DRAFT', 'EVIDENCE_REQUIRED', 'SUPPORTED', 'NEEDS_REVIEW'];
const APPROVABLE_STATISTIC_STATUSES = ['VERIFIED', 'APPROVED_FOR_PUBLICATION'];
const APPROVABLE_EVIDENCE_CLASSES = ['FACT_VERIFIED', 'PROVIDER_METRIC', 'OPERATOR_ESTIMATE'];

function cleanOptText(value, field, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw err.validation(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return trimmed;
}

function cleanOptionalUrl(value, field) {
  if (value === undefined || value === null || value === '') return null;
  return httpsUrl(String(value), field).href;
}

export function claimFromStatistic({ statistic, citationNo, publisher = null }) {
  const explanationParts = [];
  if (statistic.metric_definition) explanationParts.push(statistic.metric_definition);
  if (statistic.population) explanationParts.push(`population: ${statistic.population}`);
  if (statistic.geography) explanationParts.push(`geography: ${statistic.geography}`);
  if (statistic.methodology) explanationParts.push(`methodology: ${statistic.methodology}`);
  return {
    claim_key: `stat:${statistic.id}`,
    claim_text: `${statistic.metric_value} ${statistic.metric_unit} — ${statistic.metric_name}`.slice(0, MAX_CLAIM_TEXT),
    claim_type: 'quantitative',
    section_ref: 'findings',
    citation_no: citationNo,
    statistic_id: statistic.id,
    evidence_id: null,
    evidence_excerpt: String(statistic.source_excerpt || '').slice(0, MAX_EXCERPT) || null,
    source_url: statistic.source_url,
    evidence_class: 'FACT_VERIFIED',
    verification_status: statistic.verification_status === 'APPROVED_FOR_PUBLICATION' ? 'SUPPORTED' : 'NEEDS_REVIEW',
    provenance: {
      statistic_id: statistic.id,
      source_id: statistic.source_id,
      publisher: publisher || null,
      metric_name: statistic.metric_name,
      metric_unit: statistic.metric_unit,
      metric_definition: statistic.metric_definition || null,
      population: statistic.population || null,
      geography: statistic.geography || null,
      sample_size: statistic.sample_size ?? null,
      methodology: statistic.methodology || null,
      observation_start: statistic.observation_start || null,
      observation_end: statistic.observation_end || null,
      publication_date: statistic.publication_date || null,
      verification_status: statistic.verification_status,
      approved_by: statistic.approved_by || null,
      approved_at: statistic.approved_at || null,
    },
    explanation: explanationParts.join('; ').slice(0, 2000) || null,
    mandatory: true,
  };
}

// Builds a qualitative claim from a brief "required_claims" entry. When the
// brief has no resolvable evidence, the claim is EVIDENCE_REQUIRED and stays
// unresolved instead of inventing a citation.
export function claimFromRequiredClaim({ entry, index, evidence = null, providerMetric = null }) {
  const base = {
    claim_key: `required:${index + 1}`,
    claim_text: String(entry.text).slice(0, MAX_CLAIM_TEXT),
    claim_type: 'qualitative',
    section_ref: 'evidence_notes',
    citation_no: null,
    statistic_id: null,
    evidence_id: null,
    evidence_excerpt: null,
    source_url: null,
    evidence_class: 'MISSING',
    verification_status: 'EVIDENCE_REQUIRED',
    provenance: {},
    explanation: null,
    mandatory: true,
  };
  if (!evidence) {
    return {
      ...base,
      explanation: entry.evidence_id
        ? `evidence record ${entry.evidence_id} is missing; provide evidence before publication`
        : 'evidence required before publication',
    };
  }
  const provenance = {
    evidence_id: evidence.evidence_id,
    evidence_type: evidence.evidence_type,
    evidence_class: evidence.evidence_class,
    verification_method: evidence.verification_method,
    verification_version: evidence.verification_version,
    verification_result: evidence.verification_result,
    captured_at: evidence.captured_at,
    content_fingerprint: evidence.content_fingerprint,
  };
  if (evidence.evidence_class === 'MISSING') {
    return { ...base, explanation: 'referenced evidence record is explicitly MISSING' };
  }
  if (evidence.evidence_class === 'MODEL_INFERENCE') {
    return {
      ...base,
      evidence_id: evidence.evidence_id,
      evidence_class: 'MODEL_INFERENCE',
      evidence_excerpt: evidence.exact_excerpt || null,
      source_url: evidence.source_url,
      provenance,
      explanation: 'model inference requires independent evidence and human review before publication',
    };
  }
  if (evidence.evidence_class === 'PROVIDER_METRIC') {
    const merged = {
      ...provenance,
      ...(providerMetric && typeof providerMetric === 'object' ? providerMetric : {}),
    };
    if (!providerMetricProvenanceComplete(merged)) {
      return {
        ...base,
        evidence_id: evidence.evidence_id,
        evidence_excerpt: evidence.exact_excerpt || null,
        source_url: evidence.source_url,
        provenance: { ...merged, intended_evidence_class: 'PROVIDER_METRIC' },
        explanation: 'provider metric requires provider identity, metric definition, extraction date and source/property provenance',
      };
    }
    return {
      ...base,
      evidence_id: evidence.evidence_id,
      evidence_class: 'PROVIDER_METRIC',
      verification_status: 'NEEDS_REVIEW',
      evidence_excerpt: evidence.exact_excerpt || null,
      source_url: evidence.source_url,
      provenance: merged,
      explanation: 'provider metric — provider provenance preserved',
    };
  }
  if (evidence.evidence_class === 'OPERATOR_ESTIMATE') {
    return {
      ...base,
      evidence_id: evidence.evidence_id,
      evidence_class: 'OPERATOR_ESTIMATE',
      verification_status: 'NEEDS_REVIEW',
      evidence_excerpt: evidence.exact_excerpt || null,
      source_url: evidence.source_url,
      provenance,
      explanation: 'operator estimate — labeled as estimate, not a verified fact',
    };
  }
  // FACT_VERIFIED (or any unknown class falls back to requiring review)
  if (evidence.evidence_class !== 'FACT_VERIFIED'
    || !['pass', 'partial'].includes(evidence.verification_result)) {
    return {
      ...base,
      evidence_id: evidence.evidence_id,
      evidence_class: 'MODEL_INFERENCE',
      verification_status: 'EVIDENCE_REQUIRED',
      evidence_excerpt: evidence.exact_excerpt || null,
      source_url: evidence.source_url,
      provenance,
      explanation: 'evidence record is not verified; independent verification required',
    };
  }
  return {
    ...base,
    evidence_id: evidence.evidence_id,
    evidence_class: 'FACT_VERIFIED',
    verification_status: 'NEEDS_REVIEW',
    evidence_excerpt: evidence.exact_excerpt || null,
    source_url: evidence.source_url,
    provenance,
    explanation: null,
  };
}

export function validateClaimInput(input, { index = 0 } = {}) {
  const field = `claims[${index}]`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw err.validation(`${field} must be an object`);
  }
  const claim_key = cleanOptText(input.claim_key, `${field}.claim_key`, 200);
  if (!claim_key) throw err.validation(`${field}.claim_key is required`);
  const claim_text = cleanOptText(input.claim_text, `${field}.claim_text`, MAX_CLAIM_TEXT);
  if (!claim_text) throw err.validation(`${field}.claim_text is required`);
  const claim_type = input.claim_type;
  if (!CLAIM_TYPES.includes(claim_type)) {
    throw err.validation(`${field}.claim_type must be one of ${CLAIM_TYPES.join(', ')}`);
  }
  const evidence_class = input.evidence_class;
  if (!CLAIM_EVIDENCE_CLASSES.includes(evidence_class)) {
    throw err.validation(`${field}.evidence_class must be one of ${CLAIM_EVIDENCE_CLASSES.join(', ')}`);
  }
  const verification_status = input.verification_status || 'DRAFT';
  if (!CLAIM_STATUSES.includes(verification_status)) {
    throw err.validation(`${field}.verification_status is invalid`);
  }
  if (!CREATION_STATUSES.includes(verification_status)) {
    throw err.validation('generated or created claims cannot start approved, rejected or stale');
  }
  const provenance = input.provenance ?? {};
  if (typeof provenance !== 'object' || Array.isArray(provenance)) {
    throw err.validation(`${field}.provenance must be an object`);
  }
  if (claim_type === 'quantitative') {
    if (!input.statistic_id) throw err.validation(`${field}: quantitative claims must reference a statistic`);
    if (!['FACT_VERIFIED', 'PROVIDER_METRIC'].includes(evidence_class)) {
      throw err.validation(`${field}: quantitative claims require FACT_VERIFIED or PROVIDER_METRIC evidence`);
    }
  }
  if (evidence_class === 'PROVIDER_METRIC' && !providerMetricProvenanceComplete(provenance)) {
    throw err.validation(`${field}: PROVIDER_METRIC requires provider, metric_definition, extracted_at and source_property provenance`);
  }
  if (evidence_class === 'MISSING' && !['EVIDENCE_REQUIRED', 'NEEDS_REVIEW', 'DRAFT'].includes(verification_status)) {
    throw err.validation(`${field}: MISSING evidence must stay unresolved`);
  }
  if (evidence_class === 'MODEL_INFERENCE' && !['EVIDENCE_REQUIRED', 'NEEDS_REVIEW', 'DRAFT'].includes(verification_status)) {
    throw err.validation(`${field}: MODEL_INFERENCE cannot be a supported fact`);
  }
  const citationNo = input.citation_no === undefined || input.citation_no === null ? null : input.citation_no;
  if (citationNo !== null && (!Number.isInteger(citationNo) || citationNo <= 0)) {
    throw err.validation(`${field}.citation_no must be a positive integer`);
  }
  const sampleUrl = cleanOptionalUrl(input.source_url, `${field}.source_url`);
  return {
    claim_key,
    claim_text,
    claim_type,
    section_ref: cleanOptText(input.section_ref, `${field}.section_ref`, 200),
    citation_no: citationNo,
    statistic_id: input.statistic_id || null,
    evidence_id: cleanOptText(input.evidence_id, `${field}.evidence_id`, 200),
    evidence_excerpt: cleanOptText(input.evidence_excerpt, `${field}.evidence_excerpt`, MAX_EXCERPT),
    source_url: sampleUrl,
    evidence_class,
    verification_status,
    provenance,
    explanation: cleanOptText(input.explanation, `${field}.explanation`, 2000),
    mandatory: input.mandatory !== false,
  };
}

// Validates that a claim may be approved. Returns nothing or throws conflict.
export function assertClaimApprovable(claim, { statistic = null, evidenceRecord = null, note = null } = {}) {
  if (!APPROVABLE_EVIDENCE_CLASSES.includes(claim.evidence_class)) {
    throw err.conflict(`claim ${claim.claim_key} with ${claim.evidence_class} evidence cannot be approved`);
  }
  if (claim.claim_type === 'quantitative') {
    if (!claim.statistic_id || !statistic) throw err.conflict(`claim ${claim.claim_key} references a missing statistic`);
    if (!APPROVABLE_STATISTIC_STATUSES.includes(statistic.verification_status)) {
      throw err.conflict(`claim ${claim.claim_key}: statistic is ${statistic.verification_status}, not VERIFIED or APPROVED_FOR_PUBLICATION`);
    }
    if (!['FACT_VERIFIED', 'PROVIDER_METRIC'].includes(claim.evidence_class)) {
      throw err.conflict(`quantitative claim ${claim.claim_key} requires factual evidence`);
    }
    if (claim.source_url !== statistic.source_url) {
      throw err.conflict(`claim ${claim.claim_key} must preserve the original statistic source_url`);
    }
    if (claim.evidence_class === 'PROVIDER_METRIC' && !providerMetricProvenanceComplete(claim.provenance)) {
      throw err.conflict(`claim ${claim.claim_key}: provider metric provenance is incomplete`);
    }
    return;
  }
  if (claim.evidence_class === 'FACT_VERIFIED') {
    if (!claim.evidence_id || !evidenceRecord) {
      throw err.conflict(`claim ${claim.claim_key} requires a verifiable evidence record`);
    }
    if (evidenceRecord.evidence_class !== 'FACT_VERIFIED'
      || !['pass', 'partial'].includes(evidenceRecord.verification_result)) {
      throw err.conflict(`claim ${claim.claim_key}: evidence record is not verified`);
    }
    if (!claim.evidence_excerpt || !String(claim.evidence_excerpt).trim()) {
      throw err.conflict(`claim ${claim.claim_key} requires an exact evidence excerpt`);
    }
    if (!claim.source_url) throw err.conflict(`claim ${claim.claim_key} requires a source URL`);
    return;
  }
  if (claim.evidence_class === 'PROVIDER_METRIC') {
    if (!providerMetricProvenanceComplete(claim.provenance)) {
      throw err.conflict(`claim ${claim.claim_key}: provider metric provenance is incomplete`);
    }
    if (!claim.evidence_excerpt) throw err.conflict(`claim ${claim.claim_key} requires an exact evidence excerpt`);
    if (!claim.source_url) throw err.conflict(`claim ${claim.claim_key} requires a source URL`);
    if (evidenceRecord && evidenceRecord.evidence_class !== 'PROVIDER_METRIC') {
      throw err.conflict(`claim ${claim.claim_key}: evidence record class does not match PROVIDER_METRIC`);
    }
    return;
  }
  if (claim.evidence_class === 'OPERATOR_ESTIMATE') {
    const explanation = (claim.explanation || '').trim() || (note || '').trim();
    if (!explanation) {
      throw err.conflict(`claim ${claim.claim_key}: operator estimate requires an explicit explanation`);
    }
  }
}

function normalizeReviewProviderMetric(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw err.validation(`${field} must be an object`);
  const provider = cleanOptText(value.provider, `${field}.provider`, 200);
  const metric_definition = cleanOptText(value.metric_definition, `${field}.metric_definition`, 1000);
  const extracted_at = cleanOptText(value.extracted_at, `${field}.extracted_at`, 60);
  const source_property = cleanOptText(value.source_property ?? value.property, `${field}.source_property`, 300);
  if (!provider || !metric_definition || !source_property
    || !extracted_at || Number.isNaN(Date.parse(extracted_at))) {
    throw err.validation(`${field} requires provider, metric_definition, extracted_at and source_property`);
  }
  return { provider, metric_definition, extracted_at: new Date(extracted_at).toISOString(), source_property };
}

export function createClaimService({
  store, repos, now = () => new Date(), log, transaction = null, txService = null,
}) {
  const audit = log || (async () => {});

  async function createForVersion(input) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).createForVersion(input));
    }
    const { articleId, articleVersion, claims, actor, role = null } = input;
    await assertActorPermission(store, { actor, role, permission: 'claim:create' });
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    if (!Number.isInteger(articleVersion) || articleVersion <= 0) throw err.validation('articleVersion must be positive');
    const created = [];
    for (let i = 0; i < claims.length; i += 1) {
      const clean = validateClaimInput(claims[i], { index: i });
      if (clean.claim_type === 'quantitative') {
        const statistic = await repos.statistics.byId(clean.statistic_id);
        if (!statistic) throw err.validation(`claims[${i}]: statistic does not exist`);
        if (!APPROVABLE_STATISTIC_STATUSES.includes(statistic.verification_status)) {
          throw err.validation(`claims[${i}]: quantitative claim statistic must be VERIFIED or APPROVED_FOR_PUBLICATION`);
        }
        clean.source_url = clean.source_url || statistic.source_url;
        clean.evidence_excerpt = clean.evidence_excerpt || String(statistic.source_excerpt || '').slice(0, MAX_EXCERPT);
      }
      const row = await store.insert('research_article_claims', {
        article_id: articleId,
        article_version: articleVersion,
        ...clean,
        reviewer: null,
        reviewed_at: null,
        review_note: null,
      });
      created.push(row);
    }
    await audit('article', articleId, 'claims_created', actor || 'system', 'ok', {
      article_version: articleVersion, claim_count: created.length,
    });
    return created;
  }

  async function claimsOfArticle(articleId, { version = null } = {}) {
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const targetVersion = version ?? article.article_version;
    return store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', targetVersion]],
      orderBy: [['claim_key', 'asc']],
    });
  }

  async function findClaim(articleId, claimId) {
    const rows = await store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['id', 'eq', claimId]], limit: 1,
    });
    if (rows.length) return rows[0];
    const byKey = await store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['claim_key', 'eq', claimId]], limit: 1,
    });
    return byKey[0] || null;
  }

  async function review(articleId, claimId, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).review(articleId, claimId, options));
    }
    const {
      decision, actor, role = null, note = null, evidence_id = null, provider_metric = null,
    } = options;
    if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated reviewer required');
    const permission = decision === 'request_evidence' ? 'claim:request_evidence' : 'claim:review';
    await assertActorPermission(store, { actor, role, permission });
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    const claim = await findClaim(articleId, claimId);
    if (!claim) throw err.notFound('claim');
    if (claim.article_version !== article.article_version) {
      throw err.conflict('claim belongs to a historical article version and cannot be reviewed');
    }
    const target = { approve: 'APPROVED', reject: 'REJECTED', request_evidence: 'EVIDENCE_REQUIRED' }[decision];
    if (!target) throw err.validation('decision must be approve, reject or request_evidence');
    const cleanNote = cleanOptText(note, 'note', 2000);
    if (decision === 'reject' && (!cleanNote || cleanNote.length < 4)) {
      throw err.validation('rejection requires a reason of at least 4 characters');
    }
    if (decision === 'request_evidence' && !cleanNote) {
      throw err.validation('requesting evidence requires a note');
    }
    if (claim.verification_status === target) {
      return { ...claim, deduplicated: true };
    }
    if (!(CLAIM_TRANSITIONS[claim.verification_status] || []).includes(target)) {
      throw err.conflict(`illegal claim transition ${claim.verification_status} -> ${target}`);
    }

    const patch = {
      verification_status: target,
      reviewer: actor,
      reviewed_at: now().toISOString(),
      review_note: cleanNote,
    };
    let effective = { ...claim, ...patch };
    let evidenceRecord = null;

    if (decision === 'approve' && evidence_id) {
      if (claim.claim_type === 'quantitative') {
        throw err.validation('quantitative claims are supported by their linked statistic, not ad-hoc evidence');
      }
      evidenceRecord = await repos.evidenceRecords.byEvidenceId(evidence_id);
      if (!evidenceRecord) throw err.validation(`evidence record ${evidence_id} does not exist`);
      if (['MISSING', 'MODEL_INFERENCE'].includes(evidenceRecord.evidence_class)) {
        throw err.conflict(`evidence record ${evidence_id} is ${evidenceRecord.evidence_class} and cannot support an approved claim`);
      }
      if (evidenceRecord.evidence_class === 'FACT_VERIFIED'
        && !['pass', 'partial'].includes(evidenceRecord.verification_result)) {
        throw err.conflict(`evidence record ${evidence_id} did not pass verification`);
      }
      const providerMeta = normalizeReviewProviderMetric(provider_metric, 'provider_metric');
      const provenance = {
        ...(claim.provenance || {}),
        evidence_id: evidenceRecord.evidence_id,
        evidence_class: evidenceRecord.evidence_class,
        evidence_type: evidenceRecord.evidence_type,
        verification_method: evidenceRecord.verification_method,
        verification_version: evidenceRecord.verification_version,
        verification_result: evidenceRecord.verification_result,
        captured_at: evidenceRecord.captured_at,
        content_fingerprint: evidenceRecord.content_fingerprint,
        ...(providerMeta || {}),
      };
      if (evidenceRecord.evidence_class === 'PROVIDER_METRIC' && !providerMetricProvenanceComplete(provenance)) {
        throw err.conflict('provider metric provenance is incomplete');
      }
      Object.assign(patch, {
        evidence_id: evidenceRecord.evidence_id,
        evidence_class: evidenceRecord.evidence_class,
        evidence_excerpt: evidenceRecord.exact_excerpt || null,
        source_url: evidenceRecord.source_url,
        provenance,
      });
      effective = { ...effective, ...patch };
    } else if (decision === 'approve') {
      if (claim.evidence_id) {
        evidenceRecord = await repos.evidenceRecords.byEvidenceId(claim.evidence_id);
      }
      effective = { ...effective, ...patch };
    }

    let statistic = null;
    if (decision === 'approve') {
      if (claim.claim_type === 'quantitative') {
        statistic = claim.statistic_id ? await repos.statistics.byId(claim.statistic_id) : null;
      }
      assertClaimApprovable(effective, { statistic, evidenceRecord, note: cleanNote });
    }

    const updated = await store.update('research_article_claims', claim.id, patch);
    await audit('article_claim', claim.id, decision, actor, target, {
      article_id: articleId, claim_key: claim.claim_key, article_version: claim.article_version,
    });
    return updated;
  }

  async function markStaleForArticle(articleId, options = {}) {
    if (!store.inTransaction && transaction && txService) {
      return transaction((txCtx) => txService(txCtx).markStaleForArticle(articleId, options));
    }
    const {
      version = null, reason = 'source evidence changed; re-review required', actor = 'system',
    } = options;
    const article = await store.get('research_articles', articleId);
    if (!article) return [];
    const targetVersion = version ?? article.article_version;
    const claims = await store.select('research_article_claims', {
      where: [['article_id', 'eq', articleId], ['article_version', 'eq', targetVersion]],
    });
    const changed = [];
    for (const claim of claims) {
      if (['STALE', 'REJECTED'].includes(claim.verification_status)) continue;
      if (!(CLAIM_TRANSITIONS[claim.verification_status] || []).includes('STALE')) continue;
      const updated = await store.update('research_article_claims', claim.id, {
        verification_status: 'STALE',
        reviewer: actor,
        reviewed_at: now().toISOString(),
        review_note: String(reason).slice(0, 2000),
      });
      changed.push(updated);
    }
    if (changed.length) {
      await audit('article', articleId, 'claims_marked_stale', actor, 'ok', {
        article_version: targetVersion, claim_count: changed.length, reason,
      });
    }
    return changed;
  }

  return { createForVersion, claimsOfArticle, review, markStaleForArticle };
}
