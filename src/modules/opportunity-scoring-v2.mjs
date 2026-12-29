import { createHash } from 'node:crypto';
import { err } from '../core/errors.mjs';

export const SCORE_MODEL_VERSION = 'opportunity-score/2.0.0';
export const FACTORS = Object.freeze([
  { key: 'topical_relevance', name: 'Topical relevance', weight: 20 },
  { key: 'publisher_trustworthiness', name: 'Publisher trustworthiness', weight: 15 },
  { key: 'real_audience', name: 'Real audience', weight: 10 },
  { key: 'editorial_quality', name: 'Editorial quality', weight: 10 },
  { key: 'placement_context', name: 'Placement context', weight: 10 },
  { key: 'target_page_relevance', name: 'Target page relevance', weight: 10 },
  { key: 'contactability', name: 'Contactability', weight: 5 },
  { key: 'acquisition_probability', name: 'Acquisition probability', weight: 10 },
  { key: 'spam_reputation_safety', name: 'Spam and reputation safety', weight: 10, reverse_scored: true },
]);
export const EVIDENCE_CLASSES = Object.freeze(['FACT_VERIFIED','PROVIDER_METRIC','OPERATOR_ESTIMATE','MODEL_INFERENCE','MISSING']);
export const VETO_CODES = Object.freeze([
  'PAID_LINK_MANIPULATION','MANDATORY_RECIPROCAL_EXCHANGE','PBN_OR_LINK_FARM','PROHIBITED_PUBLISHER',
  'DECEPTIVE_OR_UNLAWFUL_PLACEMENT','NO_LEGITIMATE_EDITORIAL_PATH','UNSUITABLE_AUDIENCE_OR_CONTEXT',
]);

export function normalizeFactor(raw, { min = 0, max = 100, reverse = false } = {}) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw err.validation('raw factor value must be finite');
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    throw err.validation('normalization requires finite min < max');
  }
  const bounded = Math.max(min, Math.min(max, raw));
  const value = ((bounded - min) / (max - min)) * 100;
  return reverse ? 100 - value : value;
}

function validDate(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
function evidenceAdmissible(factor, now) {
  if (factor.evidence_class === 'MISSING' || factor.evidence_class === 'MODEL_INFERENCE') return false;
  if (factor.raw_value === null || factor.raw_value === undefined) return false;
  if (!Number.isFinite(factor.normalized_value) || factor.normalized_value < 0 || factor.normalized_value > 100) return false;
  if (!validDate(factor.captured_at)) return false;
  const ageDays = (now - Date.parse(factor.captured_at)) / 86_400_000;
  const maxAge = factor.evidence_class === 'FACT_VERIFIED' ? 365 : factor.evidence_class === 'PROVIDER_METRIC' ? 180 : 90;
  if (ageDays < 0 || ageDays > maxAge) return false;
  if (factor.evidence_class === 'FACT_VERIFIED' && (!factor.evidence_reference || !factor.source_url || !factor.verification_details
    || (typeof factor.verification_details === 'object' && Object.keys(factor.verification_details).length === 0))) return false;
  if (factor.evidence_class === 'PROVIDER_METRIC' && (!factor.provider || !['first_party','third_party'].includes(factor.provider_class) || !factor.metric_definition || !factor.evidence_reference
    || !factor.provenance || typeof factor.provenance !== 'object' || Array.isArray(factor.provenance)
    || Object.keys(factor.provenance).length === 0)) return false;
  if (factor.evidence_class === 'OPERATOR_ESTIMATE' && !factor.explanation) return false;
  return true;
}

export function scoreV2(input = {}, { now = new Date() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw err.validation('scoring input must be an object');
  if (input.factors !== undefined && (!input.factors || typeof input.factors !== 'object' || Array.isArray(input.factors))) throw err.validation('factors must be an object keyed by factor name');
  if (input.vetoes !== undefined && !Array.isArray(input.vetoes)) throw err.validation('vetoes must be an array');
  if (FACTORS.reduce((sum, factor) => sum + factor.weight, 0) !== 100) throw new Error('scoring weights must total 100');
  const byKey = input.factors || {};
  const unknownFactors = Object.keys(byKey).filter((key) => !FACTORS.some((factor) => factor.key === key));
  if (unknownFactors.length) throw err.validation(`unknown scoring factor: ${unknownFactors[0]}`);
  const factors = FACTORS.map((definition) => {
    const supplied = byKey[definition.key] || { evidence_class: 'MISSING' };
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw err.validation(`${definition.key} must be an object`);
    const evidenceClass = supplied.evidence_class || 'MISSING';
    if (!EVIDENCE_CLASSES.includes(evidenceClass)) throw err.validation(`invalid evidence class for ${definition.key}`);
    if (evidenceClass === 'MISSING' && ((supplied.normalized_value !== undefined && supplied.normalized_value !== null)
      || (supplied.raw_value !== undefined && supplied.raw_value !== null))) {
      throw err.validation(`MISSING ${definition.key} must not carry a raw or normalized value`);
    }
    if (evidenceClass !== 'MISSING' && supplied.normalized_value !== undefined
      && (typeof supplied.normalized_value !== 'number' || !Number.isFinite(supplied.normalized_value)
        || supplied.normalized_value < 0 || supplied.normalized_value > 100)) {
      throw err.validation(`${definition.key}.normalized_value must be 0-100`);
    }
    const value = evidenceAdmissible({ ...supplied, evidence_class: evidenceClass }, now.getTime())
      ? supplied.normalized_value : null;
    const missingReason = value !== null ? null
      : evidenceClass === 'MODEL_INFERENCE' ? 'model inference requires human validation'
        : evidenceClass === 'MISSING' ? (supplied.missing_reason || 'no evidence supplied')
          : 'evidence is incomplete, invalid, or stale';
    return {
      ...definition, raw_value: supplied.raw_value ?? null, normalized_value: supplied.normalized_value ?? null,
      evidence_class: evidenceClass, evidence_reference: supplied.evidence_reference || null,
      source_url: supplied.source_url || null, provider: supplied.provider || null,
      provider_class: supplied.provider_class || null,
      verification_details: supplied.verification_details || null,
      provenance: supplied.provenance || null, metric_definition: supplied.metric_definition || null,
      captured_at: supplied.captured_at || null, freshness_status: value === null ? (evidenceClass === 'MISSING' ? 'unknown' : 'stale_or_incomplete') : 'fresh',
      explanation: supplied.explanation || missingReason || 'admissible evidence supplied', missing_reason: missingReason,
      points: value === null ? null : definition.weight * value / 100,
      known: value !== null, requires_human_review: evidenceClass === 'OPERATOR_ESTIMATE' || evidenceClass === 'MODEL_INFERENCE',
    };
  });
  const knownWeight = factors.filter((f) => f.known).reduce((sum, f) => sum + f.weight, 0);
  const coverage = knownWeight / 100;
  const rawScore = knownWeight ? factors.reduce((sum, f) => sum + (f.points || 0), 0) * 100 / knownWeight : null;
  const vetoes = (input.vetoes || []).map((veto) => {
    if (!VETO_CODES.includes(veto.code)) throw err.validation('unknown hard veto code');
    if (!veto.explanation || !veto.actor || !validDate(veto.timestamp) || (!veto.evidence_reference && veto.operator_decision !== true)) {
      throw err.validation(`veto ${veto.code} requires explanation, actor, timestamp, and evidence or explicit operator decision`);
    }
    return { code: veto.code, explanation: veto.explanation, evidence_reference: veto.evidence_reference || null,
      operator_decision: veto.operator_decision === true, actor: veto.actor, timestamp: new Date(veto.timestamp).toISOString() };
  });
  let grade = 'INSUFFICIENT_DATA';
  let state = 'INSUFFICIENT_DATA';
  if (coverage >= 0.6) {
    grade = coverage >= 0.8 && rawScore >= 75 ? 'A'
      : coverage >= 0.7 && rawScore >= 60 ? 'B'
        : coverage >= 0.6 && rawScore >= 45 ? 'C' : 'D';
    state = vetoes.length ? 'VETOED' : 'SCORABLE';
  }
  const reviewEligible = coverage >= 0.6 && vetoes.length === 0;
  const fingerprintVetoes = vetoes.map(({ code, explanation, evidence_reference, operator_decision }) => ({
    code, explanation, evidence_reference, operator_decision,
  }));
  const fingerprint = createHash('sha256').update(JSON.stringify({ model: SCORE_MODEL_VERSION, material_context: input.material_context || null, factors, vetoes: fingerprintVetoes })).digest('hex');
  return { model_version: SCORE_MODEL_VERSION, factors, vetoes, score: rawScore === null ? null : Number(rawScore.toFixed(6)), presentation_score: rawScore === null ? null : Math.round(rawScore), coverage, grade, state: vetoes.length ? 'VETOED' : state,
    known_weight: knownWeight, requires_human_review: factors.some((f) => f.requires_human_review), review_eligible: reviewEligible, input_fingerprint: fingerprint };
}
