// Backlink Earning: natural-link opportunity discovery records, scoring and
// classification. Policy is hard-coded: paid links, PBN/link-farm networks,
// spam/comment links and link exchanges are rejected, never scored up.
// Scores use only operator-supplied signals — nothing is invented; missing
// signals score 0 and are named in the explanation.
import { err } from '../core/errors.mjs';
import { httpsUrl } from '../core/schema.mjs';

export const OPPORTUNITY_TYPES = [
  'directory', 'resource_page', 'guest_article', 'digital_pr',
  'unlinked_mention', 'broken_link', 'partnership', 'community',
];
export const OPPORTUNITY_STATUSES = [
  'discovered', 'qualified', 'approved', 'in_outreach', 'won', 'lost', 'rejected',
];
const TRANSITIONS = {
  discovered: ['qualified', 'rejected'],
  qualified: ['approved', 'rejected', 'discovered'],
  approved: ['in_outreach', 'rejected'],
  in_outreach: ['won', 'lost', 'approved'],
  won: [], lost: ['discovered'], rejected: [],
};
const BANNED_NETWORKS = new Set(['pbn', 'link_farm', 'paid_network', 'spam']);

function boundedSignal(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw err.validation(`${field} must be a number 0-100 (operator-supplied signal)`);
  }
  return value;
}

// Explainable scoring: weighted factors, each named with its contribution.
export function scoreOpportunity(input) {
  const factors = [];
  const add = (name, points, max, note) => factors.push({ name, points, max, note });
  const relevance = boundedSignal(input.relevance, 'relevance');
  const authority = boundedSignal(input.authority_estimate, 'authority_estimate');
  const editorial = boundedSignal(input.editorial_fit, 'editorial_fit');
  add('relevance', relevance === null ? 0 : Math.round(relevance * 0.35), 35,
    relevance === null ? 'not supplied' : `operator relevance ${relevance}/100`);
  add('authority', authority === null ? 0 : Math.round(authority * 0.30), 30,
    authority === null ? 'not supplied (no third-party metric configured)' : `operator authority estimate ${authority}/100`);
  add('editorial_fit', editorial === null ? 0 : Math.round(editorial * 0.20), 20,
    editorial === null ? 'not supplied' : `editorial fit ${editorial}/100`);
  add('contactability', input.contact_email || input.contact_form_url ? 10 : 0, 10,
    input.contact_email ? 'named contact email' : input.contact_form_url ? 'contact form' : 'no contact route recorded');
  add('asset_ready', input.research_article_id ? 5 : 0, 5,
    input.research_article_id ? 'linked citable research asset' : 'no linked research asset yet');
  const score = factors.reduce((sum, f) => sum + f.points, 0);
  const grade = score >= 70 ? 'A' : score >= 50 ? 'B' : score >= 30 ? 'C' : 'D';
  return { score, grade, factors };
}

export function policyViolation(input) {
  if (input.paid_link_offered) return 'paid link offered: refused by policy';
  if (input.link_exchange_required) return 'reciprocal link exchange required: refused by policy';
  if (BANNED_NETWORKS.has(String(input.network_type || '').toLowerCase())) {
    return `network_type ${input.network_type}: refused by policy`;
  }
  return null;
}

export function createOpportunityService({ store, audit }) {
  async function create(input, { actor }) {
    if (!OPPORTUNITY_TYPES.includes(input?.type)) {
      throw err.validation(`type must be one of ${OPPORTUNITY_TYPES.join(', ')}`);
    }
    const target = httpsUrl(String(input.target_page_url || ''), 'target_page_url');
    const violation = policyViolation(input);
    const { score, grade, factors } = scoreOpportunity(input);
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
      score, grade, score_factors: factors,
      status: violation ? 'rejected' : 'discovered',
      rejection_reason: violation,
      approved_by: null, approved_at: null,
    });
    await audit('opportunity', row.id, violation ? 'policy_reject' : 'create', actor,
      violation ? 'rejected' : 'ok', { score, grade, violation });
    return row;
  }

  async function transition(id, to, { actor }) {
    const row = await store.get('opportunities', id);
    if (!row) throw err.notFound('opportunity');
    if (!(TRANSITIONS[row.status] || []).includes(to)) {
      throw err.conflict(`illegal opportunity transition ${row.status} -> ${to}`);
    }
    const patch = { status: to };
    if (to === 'approved') { // human approval gate before any outreach
      patch.approved_by = actor; patch.approved_at = new Date().toISOString();
    }
    if (to === 'rejected') patch.rejection_reason = row.rejection_reason || 'rejected by operator';
    const updated = await store.update('opportunities', id, patch);
    await audit('opportunity', id, `transition_${to}`, actor, 'ok', { from: row.status });
    return updated;
  }

  return {
    create, transition,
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
