// P09 P07 scoring gate. Outreach (draft validation, approval, queueing and
// worker delivery) must prove that the opportunity is a currently approved,
// fresh, veto-free Scoring V2 result. A legacy score, stale approval,
// invalidated approval, vetoed run, or lost/rejected opportunity fails closed.
import { err } from '../core/errors.mjs';
import { SCORE_MODEL_VERSION } from '../modules/opportunity-scoring-v2.mjs';

export const OUTREACH_REQUIRED_COVERAGE = 0.6;
export const OUTREACH_ELIGIBLE_STATUSES = Object.freeze(['approved', 'in_outreach']);

export function evaluateOpportunityEligibility(opportunity, run, { allowInOutreach = false } = {}) {
  const reasons = [];
  if (!opportunity) {
    return { eligible: false, reasons: ['opportunity_not_found'], opportunity: null, run: run || null };
  }
  const allowedStatuses = allowInOutreach ? OUTREACH_ELIGIBLE_STATUSES : ['approved'];
  if (!allowedStatuses.includes(opportunity.status)) {
    reasons.push(`opportunity_status_${opportunity.status}`);
  }
  if (['rejected', 'lost'].includes(opportunity.status)) reasons.push('opportunity_rejected_or_lost');
  if (!opportunity.approved_by || !opportunity.approved_at) reasons.push('opportunity_not_human_approved');
  if (opportunity.approval_invalidated_at) reasons.push('opportunity_approval_invalidated');
  if (opportunity.score_model_version !== SCORE_MODEL_VERSION) reasons.push('opportunity_score_model_not_active_v2');
  if (!opportunity.latest_score_run_id) reasons.push('opportunity_missing_scoring_run');
  if (!run) {
    reasons.push('scoring_run_missing');
  } else {
    if (run.opportunity_id !== opportunity.id) reasons.push('scoring_run_opportunity_mismatch');
    if (run.id !== opportunity.latest_score_run_id) reasons.push('scoring_run_is_not_latest');
    if (run.model_version !== SCORE_MODEL_VERSION) reasons.push('scoring_run_model_not_v2');
    if (run.scoring_state !== 'SCORABLE') reasons.push(`scoring_state_${run.scoring_state}`);
    if (Number(run.coverage) < OUTREACH_REQUIRED_COVERAGE) reasons.push('scoring_coverage_below_threshold');
    if (run.review_eligible !== true) reasons.push('scoring_not_review_eligible');
    if (Array.isArray(run.vetoes) && run.vetoes.length > 0) reasons.push('active_veto');
    if (opportunity.score !== run.presentation_score) reasons.push('opportunity_score_fingerprint_mismatch');
    if (opportunity.grade !== run.grade) reasons.push('opportunity_grade_fingerprint_mismatch');
    if (!/^[a-f0-9]{64}$/.test(String(run.input_fingerprint || ''))) reasons.push('scoring_fingerprint_invalid');
  }
  return {
    eligible: reasons.length === 0,
    reasons,
    opportunity,
    run: run || null,
    scoring_run_id: run?.id || null,
    scoring_fingerprint: run?.input_fingerprint || null,
  };
}

export async function evaluateOpportunity({ store, scoring, opportunityId, allowInOutreach = false }) {
  const opportunity = await store.get('opportunities', opportunityId);
  if (!opportunity) return evaluateOpportunityEligibility(null, null);
  let run = null;
  if (opportunity.latest_score_run_id) run = await scoring.getRun(opportunity.latest_score_run_id);
  return evaluateOpportunityEligibility(opportunity, run, { allowInOutreach });
}

export async function assertOpportunityEligible({
  store, scoring, opportunityId, allowInOutreach = false,
}) {
  const result = await evaluateOpportunity({ store, scoring, opportunityId, allowInOutreach });
  if (!result.eligible) {
    throw err.conflict(`opportunity is not eligible for outreach: ${result.reasons.join(', ')}`);
  }
  return result;
}

// Legacy opportunities may carry contact_email; P09 treats that only as a
// hint for manual contact discovery (it is never auto-used as a recipient).
export function missingContactStatus(opportunity) {
  if (!opportunity) return 'no_opportunity';
  return 'contact_missing';
}
