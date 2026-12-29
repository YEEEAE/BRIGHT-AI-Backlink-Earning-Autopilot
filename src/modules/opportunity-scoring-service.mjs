import { randomUUID } from 'node:crypto';
import { err } from '../core/errors.mjs';
import { scoreV2 } from './opportunity-scoring-v2.mjs';

export function createOpportunityScoringService({ store, audit, now = () => new Date() }) {
  async function score(opportunityId, input, { actor }) {
    if (!actor) throw err.unauthorized('authenticated actor required');
    if (!store.inTransaction) return store.transaction((tx) => createOpportunityScoringService({ store: tx, audit: (...args) => tx.insert('audit_logs', {
      entity_type: args[0], entity_id: String(args[1]), action: args[2], actor: args[3], result: args[4], details: args[5] || {},
    }), now }).score(opportunityId, input, { actor }));
    const opportunity = await store.get('opportunities', opportunityId);
    if (!opportunity) throw err.notFound('opportunity');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw err.validation('scoring input must be an object');
    if (input.vetoes !== undefined && !Array.isArray(input.vetoes)) throw err.validation('vetoes must be an array');
    const scoringAt = now();
    const scoringInput = { ...input, material_context: {
      opportunity_id: opportunity.id, type: opportunity.type, publisher_domain: opportunity.domain,
      publisher_page_url: opportunity.target_page_url, target_url: opportunity.suggested_target_url,
    }, vetoes: (input?.vetoes || []).map((veto) => ({
      ...veto, actor, timestamp: scoringAt.toISOString(),
    })) };
    for (const [factorKey, factor] of Object.entries(scoringInput.factors || {})) {
      const providerId = String(factor?.provider || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (factor?.evidence_class === 'PROVIDER_METRIC' && ['gsc','googlesearchconsole'].includes(providerId)
        && ['publisher_trustworthiness','real_audience'].includes(factorKey)
        && /\bclicks?\b/i.test(`${String(factor.metric_definition || '')} ${JSON.stringify(factor.provenance || {})}`)) {
        throw err.validation('GSC clicks cannot be used as publisher authority or market-wide audience');
      }
      if (factor?.evidence_class !== 'FACT_VERIFIED') continue;
      const [contractEvidence, phaseEvidence, candidateLinks] = await Promise.all([
        store.select('evidence_records', { where: [['evidence_id','eq',factor.evidence_reference],['related_type','eq','opportunity'],['related_id','eq',opportunityId]], limit: 1 }),
        store.select('phase06_evidence', { where: [['evidence_id','eq',factor.evidence_reference],['related_type','eq','opportunity'],['related_id','eq',opportunityId]], limit: 1 }),
        store.select('discovery_candidates', { where: [['promoted_opportunity_id','eq',opportunityId]], limit: 100 }),
      ]);
      let candidateEvidence = [];
      if (candidateLinks.length) candidateEvidence = await store.select('phase06_evidence', { where: [
        ['related_type','eq','discovery_candidate'], ['related_id','eq',candidateLinks[0].id], ['evidence_id','eq',factor.evidence_reference],
      ], limit: 1 });
      const evidenceRecord = [...contractEvidence,...phaseEvidence,...candidateEvidence].find((record) => record.evidence_class === 'FACT_VERIFIED');
      if (!evidenceRecord) {
        throw err.validation(`FACT_VERIFIED ${factorKey} must reference append-only evidence attached to this opportunity or its promoted candidate`);
      }
      const factorCapturedAt = Date.parse(factor.captured_at);
      const evidenceCapturedAt = Date.parse(evidenceRecord.captured_at);
      if (factor.source_url !== evidenceRecord.source_url || !Number.isFinite(evidenceCapturedAt) || factorCapturedAt !== evidenceCapturedAt) {
        throw err.validation(`FACT_VERIFIED ${factorKey} source URL and captured timestamp must match the referenced evidence record`);
      }
    }
    const result = scoreV2(scoringInput, { now: scoringAt });
    const previousApproval = opportunity.status === 'approved' || opportunity.status === 'in_outreach'
      ? { status: opportunity.status, approved_by: opportunity.approved_by, approved_at: opportunity.approved_at } : null;
    const inserted = await store.insertIfAbsent('opportunity_score_runs', {
      id: randomUUID(), opportunity_id: opportunityId, model_version: result.model_version,
      score: result.score, presentation_score: result.presentation_score, grade: result.grade,
      coverage: result.coverage, scoring_state: result.state, input_fingerprint: result.input_fingerprint,
      requires_human_review: result.requires_human_review, actor,
    }, ['opportunity_id','model_version','input_fingerprint']);
    const run = inserted.row;
    if (!inserted.inserted) return getRun(run.id);
    for (const factor of result.factors) await store.insert('opportunity_score_factors', {
      score_run_id: run.id, factor_key: factor.key, display_name: factor.name, weight: factor.weight,
      reverse_scored: factor.reverse_scored === true,
      raw_value: factor.raw_value, normalized_value: factor.known ? factor.normalized_value : null,
      evidence_class: factor.evidence_class, evidence_reference: factor.evidence_reference,
      source_url: factor.source_url, verification_details: factor.verification_details,
      provider: factor.provider, provider_class: factor.provider_class, provenance: factor.provenance,
      metric_definition: factor.metric_definition, captured_at: factor.captured_at,
      freshness_status: factor.freshness_status, explanation: factor.explanation,
      calculated_points: factor.points, missing_reason: factor.missing_reason,
    });
    for (const veto of result.vetoes) await store.insert('opportunity_score_vetoes', {
      score_run_id: run.id, veto_code: veto.code, explanation: veto.explanation,
      evidence_reference: veto.evidence_reference, operator_decision: veto.operator_decision,
      actor: veto.actor, occurred_at: veto.timestamp,
    });
    const invalidated = Boolean(previousApproval);
    await store.update('opportunities', opportunityId, {
      latest_score_run_id: run.id, score_model_version: result.model_version,
      score: result.presentation_score, grade: result.grade,
      score_factors: result.factors,
      status: result.vetoes.length ? 'rejected' : invalidated ? 'qualified' : opportunity.status,
      rejection_reason: result.vetoes.length ? result.vetoes.map((v) => `${v.code}: ${v.explanation}`).join('; ').slice(0, 2000) : opportunity.rejection_reason,
      approved_by: invalidated || result.vetoes.length ? null : opportunity.approved_by,
      approved_at: invalidated || result.vetoes.length ? null : opportunity.approved_at,
      approval_invalidated_at: invalidated ? now().toISOString() : opportunity.approval_invalidated_at,
      approval_invalidation_reason: invalidated ? 'scoring inputs or model changed; reviewer decision required' : opportunity.approval_invalidation_reason,
      score_state: result.state,
    });
    await audit('opportunity', opportunityId, 'score_v2', actor, result.state, {
      score_run_id: run.id, model_version: result.model_version, coverage: result.coverage,
      input_fingerprint: result.input_fingerprint, veto_codes: result.vetoes.map((v) => v.code),
      approval_invalidated: invalidated, prior_approval: previousApproval,
    });
    return getRun(run.id);
  }

  async function getRun(id) {
    const run = await store.get('opportunity_score_runs', id);
    if (!run) return null;
    const [factors, vetoes] = await Promise.all([
      store.select('opportunity_score_factors', { where: [['score_run_id','eq',id]], orderBy: [['factor_key','asc']] }),
      store.select('opportunity_score_vetoes', { where: [['score_run_id','eq',id]], orderBy: [['occurred_at','asc']] }),
    ]);
    return { ...run, factors, vetoes, review_eligible: run.coverage >= 0.6 && run.scoring_state === 'SCORABLE', missing_requirements: factors.filter((f) => f.missing_reason).map((f) => ({ factor: f.factor_key, reason: f.missing_reason })) };
  }
  async function latest(opportunityId) {
    const opportunity = await store.get('opportunities', opportunityId);
    if (!opportunity) throw err.notFound('opportunity');
    return opportunity.latest_score_run_id ? getRun(opportunity.latest_score_run_id) : null;
  }
  async function history(opportunityId, { page = 1, per_page = 20 } = {}) {
    if (!(await store.get('opportunities', opportunityId))) throw err.notFound('opportunity');
    const size = Math.min(100, Math.max(1, Number(per_page) || 20));
    const currentPage = Math.max(1, Number(page) || 1);
    const [total, runs] = await Promise.all([
      store.count('opportunity_score_runs', { where: [['opportunity_id','eq',opportunityId]] }),
      store.select('opportunity_score_runs', { where: [['opportunity_id','eq',opportunityId]], orderBy: [['created_at','desc'],['id','desc']], limit: size, offset: (currentPage-1)*size }),
    ]);
    return { data: await Promise.all(runs.map((run) => getRun(run.id))), pagination: { page: currentPage, per_page: size, total } };
  }
  return { score, latest, history, getRun };
}
