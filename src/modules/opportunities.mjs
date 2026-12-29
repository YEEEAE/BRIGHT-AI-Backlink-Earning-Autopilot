// Opportunity lifecycle, hard policy classification and Scoring V2 wiring.
import { err } from '../core/errors.mjs';
import { httpsUrl } from '../core/schema.mjs';
import { createOpportunityScoringService } from './opportunity-scoring-service.mjs';
import { VETO_CODES } from './opportunity-scoring-v2.mjs';

export const OPPORTUNITY_TYPES = [
  'directory', 'resource_page', 'guest_article', 'digital_pr',
  'unlinked_mention', 'broken_link', 'partnership', 'community',
];
export const OPPORTUNITY_STATUSES = [
  'discovered', 'qualified', 'approved', 'in_outreach', 'won', 'lost', 'rejected',
];
const TRANSITIONS = {
  discovered: ['qualified', 'rejected'],
  qualified: ['approved', 'rejected'],
  approved: ['in_outreach', 'rejected'],
  in_outreach: ['won', 'lost', 'approved'],
  won: [], lost: ['discovered'], rejected: [],
};
const BANNED_NETWORKS = new Set(['pbn', 'link_farm', 'paid_network', 'spam']);

export function policyViolation(input) {
  if (input.paid_link_offered) return 'paid link offered: refused by policy';
  if (input.link_exchange_required) return 'reciprocal link exchange required: refused by policy';
  if (BANNED_NETWORKS.has(String(input.network_type || '').toLowerCase())) {
    return `network_type ${input.network_type}: refused by policy`;
  }
  return null;
}

export function createOpportunityService({ store, audit }) {
  const scoring = createOpportunityScoringService({ store, audit });
  async function create(input, { actor }) {
    if (!store.inTransaction) return store.transaction((tx) => {
      const txAudit = (entityType, entityId, action, auditActor, result, details = {}) => tx.insert('audit_logs', {
        entity_type: entityType, entity_id: String(entityId), action, actor: auditActor, result, details,
      });
      return createOpportunityService({ store: tx, audit: txAudit }).create(input, { actor });
    });
    if (!OPPORTUNITY_TYPES.includes(input?.type)) {
      throw err.validation(`type must be one of ${OPPORTUNITY_TYPES.join(', ')}`);
    }
    const target = httpsUrl(String(input.target_page_url || ''), 'target_page_url');
    const violation = policyViolation(input);
    const vetoCode = !violation ? null
      : input.paid_link_offered ? VETO_CODES[0]
        : input.link_exchange_required ? VETO_CODES[1]
          : ['pbn','link_farm','paid_network'].includes(String(input.network_type || '').toLowerCase()) ? VETO_CODES[2] : VETO_CODES[3];
    const row = await store.insert('opportunities', {
      type: input.type,
      domain: target.hostname.toLowerCase(),
      target_page_url: target.href,
      title: String(input.title || '').slice(0, 300) || target.hostname,
      contact_name: input.contact_name || null,
      contact_email: input.contact_email || null,
      contact_form_url: input.contact_form_url ? httpsUrl(input.contact_form_url, 'contact_form_url').href : null,
      relevance: input.relevance ?? null,
      authority_estimate: input.authority_estimate ?? null,
      editorial_fit: input.editorial_fit ?? null,
      research_article_id: input.research_article_id || null,
      suggested_anchor: input.suggested_anchor || null,
      suggested_target_url: input.suggested_target_url
        ? httpsUrl(input.suggested_target_url, 'suggested_target_url').href : null,
      notes: input.notes || null,
      score: 0, grade: 'INSUFFICIENT_DATA', score_factors: [],
      score_model_version: 'opportunity-score/2.0.0', score_state: 'INSUFFICIENT_DATA',
      status: violation ? 'rejected' : 'discovered',
      rejection_reason: violation,
      approved_by: null, approved_at: null,
    });
    await audit('opportunity', row.id, violation ? 'policy_reject' : 'create', actor,
      violation ? 'rejected' : 'ok', { score: row.score, grade: row.grade, violation });
    await scoring.score(row.id, { vetoes: vetoCode ? [{
      code: vetoCode, explanation: violation, operator_decision: true,
    }] : [] }, { actor });
    return (await store.get('opportunities', row.id));
  }

  async function transition(id, to, { actor, reason = null }) {
    const row = await store.get('opportunities', id);
    if (!row) throw err.notFound('opportunity');
    if (!(TRANSITIONS[row.status] || []).includes(to)) {
      throw err.conflict(`illegal opportunity transition ${row.status} -> ${to}`);
    }
    if ((row.status === 'lost' && to === 'discovered') || (row.status === 'in_outreach' && to === 'approved')) {
      if (typeof reason !== 'string' || reason.trim().length < 8) throw err.validation('reopening requires an explicit reason of at least 8 characters');
    }
    if (to === 'approved') {
      const latest = await scoring.latest(id);
      if (!latest || !latest.review_eligible) throw err.conflict('opportunity requires a scorable, veto-free v2 result with at least 60% evidence coverage');
    }
    const patch = { status: to };
    if (to === 'approved') { // human approval gate before any outreach
      patch.approved_by = actor; patch.approved_at = new Date().toISOString();
    }
    if (row.status === 'in_outreach' && to === 'approved') {
      patch.approval_invalidated_at = new Date().toISOString();
      patch.approval_invalidation_reason = reason.trim();
    }
    if (to === 'rejected') patch.rejection_reason = row.rejection_reason || 'rejected by operator';
    const updated = await store.update('opportunities', id, patch);
    await audit('opportunity', id, `transition_${to}`, actor, 'ok', { from: row.status, reason });
    return updated;
  }

  return {
    create, transition, scoring,
    byId: (id) => store.get('opportunities', id),
    list: ({ status = null, type = null, minScore = null } = {}) => {
      const where = [];
      if (status) where.push(['status', 'eq', status]);
      if (type) where.push(['type', 'eq', type]);
      if (minScore !== null && minScore !== undefined) where.push(['score', 'gte', minScore]);
      return store.select('opportunities', {
        where, orderBy: [['score', 'desc'], ['created_at', 'desc']],
      });
    },
  };
}
