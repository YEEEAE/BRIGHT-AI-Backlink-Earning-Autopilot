// Outreach Management: campaigns, templates, per-message human approval.
// A message can only be sent when ALL of these hold: opportunity approved by
// a human, message approved by a human, sending enabled in config, and a
// sender adapter injected (none ships enabled). Drafting never sends.
import { err } from '../core/errors.mjs';

export const MESSAGE_STATUSES = [
  'draft', 'pending_approval', 'approved', 'queued', 'sent', 'failed', 'replied', 'rejected',
];

export function renderTemplate(template, variables = {}) {
  const missing = [];
  const text = String(template).replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key) => {
    if (variables[key] === undefined || variables[key] === null || variables[key] === '') {
      missing.push(key); return '';
    }
    return String(variables[key]);
  });
  if (missing.length) throw err.validation(`template variables missing: ${[...new Set(missing)].join(', ')}`);
  return text;
}

export function createOutreachService({ store, config, audit, sender = null, opportunities }) {
  async function createCampaign(input, { actor }) {
    if (!input?.name?.trim()) throw err.validation('name is required');
    const row = await store.insert('outreach_campaigns', {
      name: input.name.trim(), goal: input.goal || null, status: 'active',
    });
    await audit('campaign', row.id, 'create', actor, 'ok', {});
    return row;
  }
  async function createTemplate(input, { actor }) {
    if (!input?.name?.trim() || !input?.subject?.trim() || !input?.body?.trim()) {
      throw err.validation('name, subject and body are required');
    }
    const row = await store.insert('outreach_templates', {
      name: input.name.trim(), subject: input.subject, body: input.body,
      language: input.language || 'ar',
    });
    await audit('template', row.id, 'create', actor, 'ok', {});
    return row;
  }

  async function draftMessage({ campaignId, opportunityId, templateId, variables = {}, to }, { actor }) {
    const campaign = await store.get('outreach_campaigns', campaignId);
    if (!campaign) throw err.notFound('campaign');
    const opportunity = opportunityId ? await opportunities.byId(opportunityId) : null;
    if (opportunityId && !opportunity) throw err.notFound('opportunity');
    const template = templateId ? await store.get('outreach_templates', templateId) : null;
    if (templateId && !template) throw err.notFound('template');
    const recipient = to || opportunity?.contact_email;
    if (!recipient) throw err.validation('recipient email required (no contact_email on opportunity)');
    const subject = template ? renderTemplate(template.subject, variables) : variables.subject;
    const body = template ? renderTemplate(template.body, variables) : variables.body;
    if (!subject || !body) throw err.validation('subject and body required (template or variables)');
    const row = await store.insert('outreach_messages', {
      campaign_id: campaignId, opportunity_id: opportunityId || null,
      template_id: templateId || null, to_email: recipient,
      subject, body, status: 'draft',
      approved_by: null, approved_at: null, sent_at: null, failure_reason: null,
    });
    await audit('outreach_message', row.id, 'draft', actor, 'ok', { opportunity_id: opportunityId || null });
    return row;
  }

  async function setStatus(id, from, to, actor, patch = {}) {
    const row = await store.get('outreach_messages', id);
    if (!row) throw err.notFound('outreach message');
    if (!from.includes(row.status)) {
      throw err.conflict(`message is ${row.status}; ${to} requires ${from.join(' or ')}`);
    }
    const updated = await store.update('outreach_messages', id, { status: to, ...patch });
    await audit('outreach_message', id, to, actor, 'ok', { from: row.status });
    return updated;
  }

  async function sendMessage(id, { actor }) {
    const row = await store.get('outreach_messages', id);
    if (!row) throw err.notFound('outreach message');
    if (row.status !== 'approved') {
      throw err.conflict(`message is ${row.status}; sending requires human-approved status`);
    }
    if (row.opportunity_id) {
      const opp = await opportunities.byId(row.opportunity_id);
      if (!opp || !['approved', 'in_outreach'].includes(opp.status)) {
        throw err.conflict('opportunity is not human-approved; sending refused');
      }
    }
    if (!config.outreachSendingEnabled || !sender) {
      await audit('outreach_message', id, 'send', actor, 'disabled', {});
      throw err.disabled('outreach sending is disabled: configure a sender adapter and '
        + 'AUTOPILOT_OUTREACH_SENDING_ENABLED=true; message stays approved, nothing sent');
    }
    try {
      const result = await sender.send({ to: row.to_email, subject: row.subject, body: row.body });
      const sent = await store.update('outreach_messages', id, {
        status: 'sent', sent_at: new Date().toISOString(), provider_ref: result?.ref || null,
      });
      if (row.opportunity_id) {
        const opp = await opportunities.byId(row.opportunity_id);
        if (opp.status === 'approved') await opportunities.transition(opp.id, 'in_outreach', { actor });
      }
      await audit('outreach_message', id, 'sent', actor, 'ok', {});
      return sent;
    } catch (e) {
      await store.update('outreach_messages', id, { status: 'failed', failure_reason: e.message });
      await audit('outreach_message', id, 'send_failed', actor, 'error', { error: e.message });
      throw e;
    }
  }

  return {
    createCampaign, createTemplate, draftMessage, sendMessage,
    submitForApproval: (id, { actor }) => setStatus(id, ['draft'], 'pending_approval', actor),
    approveMessage: (id, { actor }) => setStatus(id, ['pending_approval', 'draft'], 'approved', actor,
      { approved_by: actor, approved_at: new Date().toISOString() }),
    rejectMessage: (id, { actor }) => setStatus(id, ['draft', 'pending_approval'], 'rejected', actor),
    markReplied: (id, { actor }) => setStatus(id, ['sent'], 'replied', actor),
    byId: (id) => store.get('outreach_messages', id),
    listMessages: ({ campaignId = null, status = null } = {}) => {
      const where = [];
      if (campaignId) where.push(['campaign_id', 'eq', campaignId]);
      if (status) where.push(['status', 'eq', status]);
      return store.select('outreach_messages', { where, orderBy: [['created_at', 'asc']] });
    },
    listCampaigns: () => store.select('outreach_campaigns', { orderBy: [['created_at', 'asc']] }),
    listTemplates: () => store.select('outreach_templates', { orderBy: [['created_at', 'asc']] }),
    sendingConfigured: () => Boolean(config.outreachSendingEnabled && sender),
  };
}
