// P09 Editorial Outreach, Relationship Management & Safe Delivery.
// Evolves the legacy outreach module: campaigns/templates/messages keep their
// public service surface while all sending now requires an encrypted contact,
// a Scoring V2-eligible opportunity, an immutable approval snapshot bound to
// every relevant version/hash, suppression clearance, delivery controls and a
// transactional outbox event. No provider ships enabled by default.
import { createHash, randomUUID } from 'node:crypto';
import { err } from '../core/errors.mjs';
import { stableStringify } from '../core/outbox.mjs';
import { PermanentJobError, RetryableJobError } from '../core/job-errors.mjs';
import { createContactService } from '../outreach/contacts.mjs';
import { createSuppressionService } from '../outreach/suppressions.mjs';
import { createTemplateService, renderTemplate } from '../outreach/templates.mjs';
import { createRelationshipService } from '../outreach/relationships.mjs';
import { createOutreachAnalytics } from '../outreach/analytics.mjs';
import { evaluateOpportunity, assertOpportunityEligible } from '../outreach/eligibility.mjs';
import { resolveSender, assertSendingEnabled } from '../outreach/providers/index.mjs';
import { classifyProviderError } from '../outreach/providers/errors.mjs';
import { signPayload, verifySignedPayload } from '../outreach/crypto.mjs';
import { verifyWebhookSignature, normalizeWebhookEventType } from '../outreach/webhooks.mjs';

export { renderTemplate };

export const MESSAGE_STATUSES = Object.freeze([
  'draft', 'pending_approval', 'approved', 'queued', 'sending', 'sent', 'delivered',
  'failed', 'replied', 'rejected', 'delivery_unknown', 'bounced', 'complained',
  'unsubscribed', 'suppressed', 'cancelled', 'approval_invalidated',
]);

const SENT_STATUSES = ['sent', 'delivered', 'replied', 'bounced', 'complained', 'unsubscribed'];
// Statuses for which an already-queued outbox delivery event must be treated as
// a no-op (never resent): terminal outcomes, suppression, cancellation and
// invalidated approvals.
const SKIP_DISPATCH_STATUSES = new Set([
  'sent', 'delivered', 'replied', 'delivery_unknown', 'bounced', 'complained',
  'unsubscribed', 'suppressed', 'cancelled', 'rejected', 'failed', 'approval_invalidated',
]);
const CAMPAIGN_STATUSES = ['active', 'paused', 'archived', 'completed'];
const UNSUBSCRIBE_FOOTER_PREFIX = '\n\n---\nللإلغاء من هذه الرسائل: ';

function stripUnsubscribeFooter(body) {
  const text = String(body);
  const idx = text.lastIndexOf(UNSUBSCRIBE_FOOTER_PREFIX);
  if (idx === -1) return text;
  const tail = text.slice(idx + UNSUBSCRIBE_FOOTER_PREFIX.length);
  if (!tail.includes('\n') && tail.includes('/api/outreach/unsubscribe?token=')) {
    return text.slice(0, idx);
  }
  return text;
}

function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value), 'utf8').digest('hex');
}

function nowIso(now) { return now().toISOString(); }

function cleanReason(value, fallback = 'unspecified') {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value.trim().slice(0, 2000);
}

function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const out = {};
  const forbidden = /(^|_)(email|to|recipient|address|plaintext)($|_)/i;
  for (const [key, value] of Object.entries(metadata)) {
    if (forbidden.test(key)) continue;
    if (typeof value === 'string' && value.length > 2000) out[key] = value.slice(0, 2000);
    else if (['string', 'number', 'boolean'].includes(typeof value) || value === null) out[key] = value;
    else if (typeof value === 'object') {
      try { out[key] = JSON.parse(JSON.stringify(value)); } catch { /* ignore */ }
    }
  }
  return out;
}

function articleSnapshotHash(article) {
  return sha256({
    article_id: article.id,
    article_version: article.article_version,
    title: article.title,
    description: article.description,
    content_html: article.content_html,
    canonical_url: article.canonical_url,
    language: article.language,
    publication_status: article.publication_status,
  });
}

function messageHashes(fields) {
  const subject_hash = sha256(String(fields.subject));
  const body_hash = sha256(String(fields.body));
  const content_hash = sha256({
    message_id: fields.message_id || null,
    message_version: fields.message_version || 1,
    subject_hash,
    body_hash,
    recipient_hash: fields.recipient_hash,
    template_version_id: fields.template_version_id || null,
    template_checksum: fields.template_checksum || null,
    opportunity_id: fields.opportunity_id || null,
    article_id: fields.article_id || null,
    article_version: fields.article_version || null,
    article_snapshot_hash: fields.article_snapshot_hash || null,
  });
  return { subject_hash, body_hash, content_hash };
}

function cleanMessageSubject(value) {
  if (typeof value !== 'string' || !value.trim()) throw err.validation('subject is required');
  const subject = value.trim();
  if (subject.length > 500) throw err.validation('subject exceeds 500 chars');
  if (/[\r\n]/.test(subject)) throw err.validation('subject must not contain line breaks');
  return subject;
}

function cleanMessageBody(value) {
  if (typeof value !== 'string' || !value.trim()) throw err.validation('body is required');
  if (value.length > 100000) throw err.validation('body exceeds 100000 chars');
  return value;
}

export function createOutreachService({
  store, config, audit = async () => {}, sender = null, senderResolution = null,
  opportunities, outbox = null, now = () => new Date(),
  transaction = null, txService = null,
}) {
  const log = audit || (async () => {});
  const resolution = senderResolution || resolveSender({ config, injected: sender });
  const contacts = createContactService({ store, config, audit: log, now });
  const suppressions = createSuppressionService({ store, config, audit: log, now });
  const relationships = createRelationshipService({ store, now, audit: log });
  const analyticsService = createOutreachAnalytics({ store });
  let templates = null;

  const atomic = async (fn) => {
    if (store.inTransaction || !transaction || !txService) return fn();
    return transaction((txCtx) => fn(txService(txCtx)));
  };

  async function handleTemplateVersionCreated(template, version, actor) {
    // An updated template invalidates pending/approved messages bound to the
    // older immutable version; history remains append-only.
    const messages = await store.select('outreach_messages', {
      where: [['template_id', 'eq', template.id]],
      orderBy: [['created_at', 'asc']],
    });
    for (const message of messages) {
      if (['approved', 'pending_approval', 'queued'].includes(message.status)) {
        await invalidateApprovalsForMessage(message, {
          reasonCode: 'template_version_changed',
          reason: `template ${template.id} advanced to version ${version.version}`,
          actor,
          statusOnInvalidate: message.status === 'queued' ? 'approval_invalidated' : 'draft',
        });
      }
    }
  }

  templates = createTemplateService({
    store, audit: log, onVersionCreated: handleTemplateVersionCreated,
  });

  function messageEventRef(message) {
    return {
      contact_id: message.contact_id || null,
      opportunity_id: message.opportunity_id || null,
      campaign_id: message.campaign_id || null,
      message_id: message.id,
    };
  }

  async function recordRelationship(message, eventType, actor, metadata = {}) {
    return relationships.record({
      ...messageEventRef(message), event_type: eventType, metadata,
    }, { actor });
  }

  // -------------------------------------------------------------------------
  // Campaigns
  // -------------------------------------------------------------------------
  async function createCampaign(input, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      if (!input?.name?.trim()) throw err.validation('name is required');
      const status = input.status || 'active';
      if (!CAMPAIGN_STATUSES.includes(status)) throw err.validation('invalid campaign status');
      const name = input.name.trim();
      const existing = (await store.select('outreach_campaigns', {
        where: [['name', 'eq', name]], limit: 1,
      }))[0];
      if (existing) throw err.conflict('a campaign with this name already exists');
      const dailyLimit = input.daily_limit ?? input.dailyLimit ?? null;
      if (dailyLimit !== null && (!Number.isInteger(Number(dailyLimit)) || Number(dailyLimit) < 0)) {
        throw err.validation('daily_limit must be a non-negative integer');
      }
      const cooldown = input.domain_cooldown_hours ?? input.domainCooldownHours ?? null;
      if (cooldown !== null && (!Number.isInteger(Number(cooldown)) || Number(cooldown) < 0)) {
        throw err.validation('domain_cooldown_hours must be a non-negative integer');
      }
      const row = await store.insert('outreach_campaigns', {
        name,
        goal: input.goal || null,
        description: input.description || null,
        status,
        daily_limit: dailyLimit === null ? null : Number(dailyLimit),
        domain_cooldown_hours: cooldown === null ? null : Number(cooldown),
        follow_up_enabled: Boolean(input.follow_up_enabled ?? input.followUpEnabled ?? config.outreachFollowUpEnabled),
        sender_identity: input.sender_identity && typeof input.sender_identity === 'object'
          && !Array.isArray(input.sender_identity) ? input.sender_identity : {},
        metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
          ? input.metadata : {},
        created_by: actor.trim(),
        updated_by: null,
        paused_at: null,
        archived_at: null,
      });
      await log('campaign', row.id, 'create', actor, 'ok', {});
      return row;
    });
  }

  async function updateCampaign(id, patch = {}, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      const campaign = await store.get('outreach_campaigns', id);
      if (!campaign) throw err.notFound('campaign');
      const changes = { updated_by: actor.trim() };
      if (patch.name !== undefined) {
        if (typeof patch.name !== 'string' || !patch.name.trim()) throw err.validation('name is required');
        changes.name = patch.name.trim();
      }
      if (patch.goal !== undefined) changes.goal = patch.goal || null;
      if (patch.description !== undefined) changes.description = patch.description || null;
      if (patch.status !== undefined) {
        if (!CAMPAIGN_STATUSES.includes(patch.status)) throw err.validation('invalid campaign status');
        changes.status = patch.status;
        if (patch.status === 'paused') changes.paused_at = nowIso(now);
        if (patch.status === 'archived') changes.archived_at = nowIso(now);
      }
      if (patch.daily_limit !== undefined) {
        if (patch.daily_limit !== null && (!Number.isInteger(Number(patch.daily_limit)) || Number(patch.daily_limit) < 0)) {
          throw err.validation('daily_limit must be a non-negative integer');
        }
        changes.daily_limit = patch.daily_limit === null ? null : Number(patch.daily_limit);
      }
      if (patch.domain_cooldown_hours !== undefined) {
        if (patch.domain_cooldown_hours !== null
          && (!Number.isInteger(Number(patch.domain_cooldown_hours)) || Number(patch.domain_cooldown_hours) < 0)) {
          throw err.validation('domain_cooldown_hours must be a non-negative integer');
        }
        changes.domain_cooldown_hours = patch.domain_cooldown_hours === null ? null : Number(patch.domain_cooldown_hours);
      }
      if (patch.follow_up_enabled !== undefined) changes.follow_up_enabled = Boolean(patch.follow_up_enabled);
      if (patch.sender_identity !== undefined) {
        if (!patch.sender_identity || typeof patch.sender_identity !== 'object' || Array.isArray(patch.sender_identity)) {
          throw err.validation('sender_identity must be an object');
        }
        changes.sender_identity = patch.sender_identity;
      }
      if (patch.metadata !== undefined) {
        if (!patch.metadata || typeof patch.metadata !== 'object' || Array.isArray(patch.metadata)) {
          throw err.validation('metadata must be an object');
        }
        changes.metadata = patch.metadata;
      }
      const updated = await store.update('outreach_campaigns', id, changes);
      await log('campaign', id, 'update', actor, 'ok', { fields: Object.keys(changes) });
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Recipient / template / article composition helpers
  // -------------------------------------------------------------------------
  async function resolveRecipient(input, opportunity, actor) {
    if (input.contact_id || input.contactId) {
      return contacts.getRaw(input.contact_id || input.contactId);
    }
    if (input.to) {
      const existing = await contacts.findByEmail(input.to);
      if (existing) return existing;
      if (!input.provenance && !input.source_type) {
        throw err.validation('provenance and source_type are required for a new recipient');
      }
      const sourceType = input.source_type || 'manual_operator';
      const provenance = input.provenance || {
        source: 'message_draft_input', actor,
        ...(opportunity?.id ? { opportunity_id: opportunity.id } : {}),
      };
      const result = await contacts.ensureContact({
        email: input.to,
        source_type: sourceType,
        source_url: input.source_url || opportunity?.target_page_url || null,
        provenance,
        display_name: input.contact_name || opportunity?.contact_name || null,
      }, { actor });
      return contacts.getRaw(result.contact.id);
    }
    // P09: an opportunity's legacy contact_email field is never auto-used as a
    // recipient. A contact must be created explicitly with provenance, or an
    // explicit `to` must be supplied with provenance/source_type by the operator.
    throw err.validation('contact is required (contact_id or an explicit `to` with provenance/source_type)');
  }

  async function lookupTemplateVersion({ templateId = null, templateVersionId = null }) {
    if (templateVersionId) {
      const row = await store.get('outreach_template_versions', templateVersionId);
      if (!row) throw err.notFound('template version');
      if (templateId && row.template_id !== templateId) {
        throw err.validation('template_id does not match template_version_id');
      }
      const template = await store.get('outreach_templates', row.template_id);
      if (!template) throw err.notFound('template');
      if (!['active', 'approved'].includes(template.status)) {
        throw err.conflict(`template is ${template.status}; only active or approved templates may be used`);
      }
      return { template, version: row };
    }
    if (templateId) {
      const template = await store.get('outreach_templates', templateId);
      if (!template) throw err.notFound('template');
      if (!['active', 'approved'].includes(template.status)) {
        throw err.conflict(`template is ${template.status}; only active or approved templates may be used`);
      }
      const version = await templates.getVersion(templateId, template.current_version);
      return { template, version };
    }
    return { template: null, version: null };
  }

  async function resolveArticleBinding(input, opportunity) {
    const articleId = input.article_id || input.articleId || opportunity?.research_article_id || null;
    if (!articleId) {
      return { article: null, article_id: null, article_version: null, article_snapshot_hash: null };
    }
    const article = await store.get('research_articles', articleId);
    if (!article) throw err.notFound('article');
    return {
      article,
      article_id: article.id,
      article_version: article.article_version,
      article_snapshot_hash: articleSnapshotHash(article),
    };
  }

  function appendUnsubscribeFooter(body, token) {
    if (!token) return body;
    const origin = String(config.siteOrigin || 'https://example.com').replace(/\/+$/, '');
    const url = `${origin}/api/outreach/unsubscribe?token=${encodeURIComponent(token)}`;
    return `${stripUnsubscribeFooter(body)}${UNSUBSCRIBE_FOOTER_PREFIX}${url}`;
  }

  function unsubscribeToken(message, contact) {
    if (!config.outreachUnsubscribeSecret) return null;
    return signPayload({
      v: 1,
      typ: 'outreach_unsubscribe',
      tenant_id: store.tenantId,
      contact_id: contact.id,
      message_id: message.id,
      campaign_id: message.campaign_id || null,
      email_hash: contact.email_hash,
      iat: now().toISOString(),
    }, config.outreachUnsubscribeSecret);
  }

  async function composeMessage({
    template, version, variables, rawSubject, rawBody, messageId, contact, campaignId = null,
    useTemplate = null,
  }) {
    let subject;
    let body;
    const renderFromTemplate = useTemplate === null ? Boolean(version) : useTemplate;
    if (renderFromTemplate && version) {
      subject = renderTemplate(version.subject, variables);
      body = renderTemplate(version.body, variables);
    } else {
      subject = rawSubject;
      body = rawBody;
    }
    subject = cleanMessageSubject(subject);
    body = stripUnsubscribeFooter(cleanMessageBody(body));
    if (config.outreachUnsubscribeSecret) {
      const token = unsubscribeToken({ id: messageId, campaign_id: campaignId }, contact);
      body = appendUnsubscribeFooter(body, token);
    }
    return { subject, body };
  }

  // -------------------------------------------------------------------------
  // Draft / edit / submit / approve
  // -------------------------------------------------------------------------
  async function draftMessage(input, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      const campaignId = input?.campaignId || input?.campaign_id;
      if (!campaignId) throw err.validation('campaign_id is required');
      const campaign = await store.get('outreach_campaigns', campaignId);
      if (!campaign) throw err.notFound('campaign');
      if (campaign.status !== 'active') throw err.conflict(`campaign is ${campaign.status}; drafting requires active campaign`);
      const opportunityId = input?.opportunityId || input?.opportunity_id || null;
      if (!opportunityId) throw err.validation('opportunity_id is required for outreach');
      const opportunity = await store.get('opportunities', opportunityId);
      if (!opportunity) throw err.notFound('opportunity');
      const eligibility = await assertOpportunityEligible({
        store, scoring: opportunities.scoring, opportunityId, allowInOutreach: true,
      });
      const contact = await resolveRecipient(input, opportunity, actor.trim());
      if (contact.status !== 'active') {
        throw err.conflict(`contact is ${contact.status}; drafting a message is refused`);
      }
      const { template, version } = await lookupTemplateVersion({
        templateId: input.templateId || input.template_id || null,
        templateVersionId: input.templateVersionId || input.template_version_id || null,
      });
      const variables = input.variables && typeof input.variables === 'object' && !Array.isArray(input.variables)
        ? input.variables : {};
      const messageId = randomUUID();
      const { subject, body } = await composeMessage({
        template, version, variables,
        rawSubject: input.subject ?? variables.subject,
        rawBody: input.body ?? variables.body,
        messageId, contact, campaignId: campaign.id,
      });
      const binding = await resolveArticleBinding(input, opportunity);
      const hashes = messageHashes({
        message_id: messageId,
        message_version: 1,
        subject, body,
        recipient_hash: contact.email_hash,
        template_version_id: version?.id || null,
        template_checksum: version?.checksum || null,
        opportunity_id: opportunity.id,
        article_id: binding.article_id,
        article_version: binding.article_version,
        article_snapshot_hash: binding.article_snapshot_hash,
      });
      const row = await store.insert('outreach_messages', {
        id: messageId,
        campaign_id: campaign.id,
        opportunity_id: opportunity.id,
        template_id: template?.id || null,
        template_version_id: version?.id || null,
        template_version: version?.version || null,
        template_checksum: version?.checksum || null,
        contact_id: contact.id,
        recipient_hash: contact.email_hash,
        recipient_domain: contact.email_domain,
        subject,
        body,
        subject_hash: hashes.subject_hash,
        body_hash: hashes.body_hash,
        content_hash: hashes.content_hash,
        message_version: 1,
        status: 'draft',
        approved_by: null,
        approved_at: null,
        sent_at: null,
        failure_reason: null,
        failure_code: null,
        scoring_run_id: eligibility.scoring_run_id,
        scoring_fingerprint: eligibility.scoring_fingerprint,
        article_id: binding.article_id,
        article_version: binding.article_version,
        article_snapshot_hash: binding.article_snapshot_hash,
        idempotency_key: null,
        outbox_event_id: null,
        queued_at: null,
        delivery_status: null,
        attempt_count: 0,
        metadata: {
          ...(input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
            ? input.metadata : {}),
          variables,
        },
        created_by: actor.trim(),
        updated_by: actor.trim(),
      });
      await store.insert('outreach_message_revisions', {
        message_id: row.id,
        message_version: 1,
        recipient_hash: contact.email_hash,
        subject_hash: hashes.subject_hash,
        body_hash: hashes.body_hash,
        content_hash: hashes.content_hash,
        template_version_id: version?.id || null,
        change_reason: 'draft',
        created_by: actor.trim(),
      });
      await recordRelationship(row, 'drafted', actor, {
        template_version_id: version?.id || null,
        has_article: Boolean(binding.article_id),
      });
      await log('outreach_message', row.id, 'draft', actor, 'ok', {
        opportunity_id: opportunity.id, campaign_id: campaign.id,
        contact_id: contact.id, template_version_id: version?.id || null,
      });
      return row;
    });
  }

  async function invalidateApprovalsForMessage(message, {
    reasonCode, reason, actor = 'system', statusOnInvalidate = null,
  }) {
    const approvals = await store.select('outreach_message_approvals', {
      where: [['message_id', 'eq', message.id], ['decision', 'eq', 'APPROVED']],
      orderBy: [['decided_at', 'asc']],
    });
    const invalidated = [];
    for (const approval of approvals) {
      const existing = (await store.select('outreach_message_approval_invalidations', {
        where: [['approval_id', 'eq', approval.id]], limit: 1,
      }))[0];
      if (existing) continue;
      const result = await store.insertIfAbsent('outreach_message_approval_invalidations', {
        approval_id: approval.id,
        message_id: message.id,
        message_version: approval.message_version,
        reason_code: reasonCode,
        reason: cleanReason(reason, reasonCode),
        invalidated_by: actor,
        invalidated_at: nowIso(now),
      }, ['tenant_id', 'approval_id']);
      if (result.inserted) invalidated.push(result.row);
    }
    let latest = await store.get('outreach_messages', message.id);
    if (latest) {
      const targetStatus = statusOnInvalidate || (
        ['approved', 'pending_approval'].includes(latest.status) ? 'draft'
          : latest.status === 'queued' ? 'approval_invalidated' : latest.status
      );
      if (latest.approval_id || targetStatus !== latest.status) {
        latest = await store.update('outreach_messages', message.id, {
          approval_id: null,
          approved_by: null,
          approved_at: null,
          status: targetStatus,
          updated_by: actor,
          failure_reason: targetStatus === 'failed' || targetStatus === 'approval_invalidated'
            ? cleanReason(reason, reasonCode) : latest.failure_reason,
          failure_code: targetStatus === 'failed' || targetStatus === 'approval_invalidated'
            ? String(reasonCode || 'APPROVAL_INVALIDATED').toUpperCase() : latest.failure_code,
        });
      }
      await recordRelationship(latest, 'approval_invalidated', actor, {
        reason_code: reasonCode,
      });
    }
    return { invalidated, message: latest };
  }

  async function editMessage(id, patch = {}, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      const row = await store.get('outreach_messages', id);
      if (!row) throw err.notFound('outreach message');
      if (!['draft', 'pending_approval', 'approved', 'rejected'].includes(row.status)) {
        throw err.conflict(`message is ${row.status}; edits are not permitted after queueing/sending`);
      }
      const campaign = await store.get('outreach_campaigns', row.campaign_id);
      if (!campaign) throw err.notFound('campaign');

      let opportunityId = row.opportunity_id;
      if (patch.opportunityId !== undefined || patch.opportunity_id !== undefined) {
        opportunityId = patch.opportunityId ?? patch.opportunity_id;
      }
      if (!opportunityId) throw err.validation('opportunity_id is required for outreach');
      const opportunity = await store.get('opportunities', opportunityId);
      if (!opportunity) throw err.notFound('opportunity');
      const eligibility = await assertOpportunityEligible({
        store, scoring: opportunities.scoring, opportunityId, allowInOutreach: true,
      });

      let contact = await contacts.getRaw(row.contact_id);
      if (patch.contactId !== undefined || patch.contact_id !== undefined) {
        contact = await contacts.getRaw(patch.contactId ?? patch.contact_id);
      } else if (patch.to !== undefined) {
        contact = await resolveRecipient({
          to: patch.to,
          source_type: patch.source_type,
          source_url: patch.source_url,
          provenance: patch.provenance,
        }, opportunity, actor.trim());
      }
      if (contact.status !== 'active') throw err.conflict(`contact is ${contact.status}`);

      let template = row.template_id ? await store.get('outreach_templates', row.template_id) : null;
      let version = row.template_version_id
        ? await store.get('outreach_template_versions', row.template_version_id) : null;
      const templateChanged = patch.templateId !== undefined || patch.template_id !== undefined
        || patch.templateVersionId !== undefined || patch.template_version_id !== undefined;
      if (templateChanged) {
        const looked = await lookupTemplateVersion({
          templateId: patch.templateId || patch.template_id || null,
          templateVersionId: patch.templateVersionId || patch.template_version_id || null,
        });
        template = looked.template;
        version = looked.version;
      }
      const variables = patch.variables !== undefined
        ? (patch.variables && typeof patch.variables === 'object' && !Array.isArray(patch.variables)
          ? patch.variables : {})
        : (row.metadata?.variables && typeof row.metadata.variables === 'object' ? row.metadata.variables : {});
      const contentChanged = patch.subject !== undefined || patch.body !== undefined
        || patch.variables !== undefined || templateChanged;
      const contactChanged = contact.id !== row.contact_id;
      let subject;
      let body;
      if (contentChanged) {
        const rawSubject = patch.subject !== undefined ? patch.subject : row.subject;
        const rawBody = patch.body !== undefined ? patch.body : row.body;
        const useTemplate = templateChanged || patch.variables !== undefined;
        const composed = await composeMessage({
          template, version, variables,
          rawSubject, rawBody,
          messageId: row.id, contact, campaignId: row.campaign_id, useTemplate,
        });
        subject = composed.subject;
        body = composed.body;
      } else if (contactChanged) {
        // Recipient changed: re-sign the unsubscribe link for the new contact.
        const composed = await composeMessage({
          template, version, variables,
          rawSubject: row.subject, rawBody: row.body,
          messageId: row.id, contact, campaignId: row.campaign_id, useTemplate: false,
        });
        subject = composed.subject;
        body = composed.body;
      } else {
        subject = row.subject;
        body = row.body;
      }
      const binding = (patch.articleId !== undefined || patch.article_id !== undefined || opportunityId !== row.opportunity_id)
        ? await resolveArticleBinding({
          article_id: patch.article_id ?? patch.articleId,
        }, opportunity)
        : {
          article_id: row.article_id,
          article_version: row.article_version,
          article_snapshot_hash: row.article_snapshot_hash,
        };

      const changed = subject !== row.subject || body !== row.body
        || contact.id !== row.contact_id || opportunityId !== row.opportunity_id
        || (version?.id || null) !== (row.template_version_id || null)
        || binding.article_id !== row.article_id
        || binding.article_version !== row.article_version
        || binding.article_snapshot_hash !== row.article_snapshot_hash
        || eligibility.scoring_run_id !== row.scoring_run_id
        || eligibility.scoring_fingerprint !== row.scoring_fingerprint;
      if (!changed) return row;
      const nextVersion = Number(row.message_version) + 1;
      const hashes = messageHashes({
        message_id: row.id,
        message_version: nextVersion,
        subject,
        body,
        recipient_hash: contact.email_hash,
        template_version_id: version?.id || null,
        template_checksum: version?.checksum || null,
        opportunity_id: opportunityId,
        article_id: binding.article_id,
        article_version: binding.article_version,
        article_snapshot_hash: binding.article_snapshot_hash,
      });
      if (row.status === 'approved' || row.status === 'pending_approval') {
        await invalidateApprovalsForMessage(row, {
          reasonCode: 'message_edited',
          reason: 'message content/bindings changed after approval request or approval',
          actor: actor.trim(),
          statusOnInvalidate: 'draft',
        });
      }
      const updated = await store.update('outreach_messages', id, {
        campaign_id: row.campaign_id,
        opportunity_id: opportunityId,
        template_id: template?.id || null,
        template_version_id: version?.id || null,
        template_version: version?.version || null,
        template_checksum: version?.checksum || null,
        contact_id: contact.id,
        recipient_hash: contact.email_hash,
        recipient_domain: contact.email_domain,
        subject,
        body,
        subject_hash: hashes.subject_hash,
        body_hash: hashes.body_hash,
        content_hash: hashes.content_hash,
        message_version: nextVersion,
        status: 'draft',
        approval_id: null,
        approved_by: null,
        approved_at: null,
        scoring_run_id: eligibility.scoring_run_id,
        scoring_fingerprint: eligibility.scoring_fingerprint,
        article_id: binding.article_id ?? null,
        article_version: binding.article_version ?? null,
        article_snapshot_hash: binding.article_snapshot_hash ?? null,
        metadata: { ...(row.metadata || {}), ...(patch.metadata || {}), variables },
        updated_by: actor.trim(),
      });
      await store.insert('outreach_message_revisions', {
        message_id: id,
        message_version: nextVersion,
        recipient_hash: contact.email_hash,
        subject_hash: hashes.subject_hash,
        body_hash: hashes.body_hash,
        content_hash: hashes.content_hash,
        template_version_id: version?.id || null,
        change_reason: cleanReason(patch.reason, 'message_edited'),
        created_by: actor.trim(),
      });
      await recordRelationship(updated, 'edited', actor, { message_version: nextVersion });
      await log('outreach_message', id, 'edit', actor, 'ok', { message_version: nextVersion });
      return updated;
    });
  }

  async function changeRecipient(id, input = {}, options = {}) {
    return editMessage(id, {
      ...(input.contact_id || input.contactId ? { contactId: input.contact_id || input.contactId } : {}),
      ...(input.to ? {
        to: input.to,
        source_type: input.source_type,
        source_url: input.source_url,
        provenance: input.provenance,
      } : {}),
      reason: input.reason || 'recipient_changed',
    }, options);
  }

  async function submitForApproval(id, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      const row = await store.get('outreach_messages', id);
      if (!row) throw err.notFound('outreach message');
      if (row.status !== 'draft') {
        throw err.conflict(`message is ${row.status}; submit requires draft`);
      }
      const campaign = await store.get('outreach_campaigns', row.campaign_id);
      if (!campaign) throw err.notFound('campaign');
      if (campaign.status !== 'active') throw err.conflict('campaign is not active');
      const eligibility = await assertOpportunityEligible({
        store, scoring: opportunities.scoring, opportunityId: row.opportunity_id, allowInOutreach: true,
      });
      if (eligibility.scoring_run_id !== row.scoring_run_id
        || eligibility.scoring_fingerprint !== row.scoring_fingerprint) {
        throw err.conflict('scoring changed since draft; edit/refresh the message before submitting');
      }
      const bindings = await validateMessageBindings(row, { requireTemplateCurrent: true });
      if (bindings.reasons.length) {
        throw err.conflict(`message bindings are stale: ${bindings.reasons.join(', ')}`);
      }
      const contact = bindings.contact;
      if (contact.email_hash !== row.recipient_hash) throw err.conflict('recipient binding mismatch');
      if (contact.status !== 'active') throw err.conflict(`contact is ${contact.status}`);
      const suppressed = await suppressions.isSuppressed(contact);
      if (suppressed.suppressed) {
        throw err.conflict(`recipient is suppressed (${suppressed.matched.map((r) => r.reason).join(', ')})`);
      }
      const updated = await store.update('outreach_messages', id, {
        status: 'pending_approval', updated_by: actor.trim(),
      });
      await recordRelationship(updated, 'submitted_for_approval', actor, {});
      await log('outreach_message', id, 'submit_for_approval', actor, 'ok', {});
      return updated;
    });
  }

  async function resolveApprovalActor({ actor, role = null } = {}) {
    if (typeof actor !== 'string' || !actor.trim()) {
      throw err.unauthorized('authenticated reviewer required');
    }
    const cleanActor = actor.trim();
    if (typeof role === 'string' && role.trim()) {
      if (role.trim() !== 'reviewer') {
        throw err.forbidden('only a reviewer can approve or reject outreach messages');
      }
      return { actor: cleanActor, role: 'reviewer' };
    }
    const found = (await store.select('tenant_actors', {
      where: [['name', 'eq', cleanActor], ['status', 'eq', 'active']], limit: 1,
    }))[0];
    if (!found) {
      throw err.forbidden('an active provisioned reviewer actor is required to approve or reject outreach messages');
    }
    if (found.role !== 'reviewer') {
      throw err.forbidden('only a reviewer can approve or reject outreach messages');
    }
    return { actor: cleanActor, role: 'reviewer' };
  }

  async function validateMessageBindings(message, { requireTemplateCurrent = true } = {}) {
    const reasons = [];
    if (!message.opportunity_id) reasons.push('opportunity_missing');
    let contact = null;
    if (!message.contact_id) reasons.push('contact_missing');
    else {
      try { contact = await contacts.getRaw(message.contact_id); } catch { contact = null; }
      if (!contact) reasons.push('contact_missing');
      else {
        if (contact.email_hash !== message.recipient_hash) reasons.push('recipient_hash_mismatch');
        if (contact.status !== 'active') reasons.push(`contact_status_${contact.status}`);
      }
    }
    if (message.template_version_id) {
      const version = await store.get('outreach_template_versions', message.template_version_id);
      if (!version) reasons.push('template_version_missing');
      else if (version.checksum !== message.template_checksum) reasons.push('template_checksum_mismatch');
      if (requireTemplateCurrent && message.template_id) {
        const template = await store.get('outreach_templates', message.template_id);
        if (!template || template.current_version !== message.template_version) {
          reasons.push('template_version_not_current');
        }
      }
    }
    if (message.article_id) {
      const article = await store.get('research_articles', message.article_id);
      if (!article) reasons.push('article_missing');
      else {
        if (article.article_version !== message.article_version) reasons.push('article_version_changed');
        if (articleSnapshotHash(article) !== message.article_snapshot_hash) reasons.push('article_content_changed');
      }
    }
    const expected = messageHashes({
      message_id: message.id,
      message_version: message.message_version,
      subject: message.subject,
      body: message.body,
      recipient_hash: message.recipient_hash,
      template_version_id: message.template_version_id,
      template_checksum: message.template_checksum,
      opportunity_id: message.opportunity_id,
      article_id: message.article_id,
      article_version: message.article_version,
      article_snapshot_hash: message.article_snapshot_hash,
    });
    if (expected.subject_hash !== message.subject_hash) reasons.push('subject_hash_mismatch');
    if (expected.body_hash !== message.body_hash) reasons.push('body_hash_mismatch');
    if (expected.content_hash !== message.content_hash) reasons.push('content_hash_mismatch');
    return { reasons, contact, hashes: expected };
  }

  async function buildApprovalFields(message, actorInfo, decision, notes) {
    if (!message.opportunity_id) throw err.validation('message has no opportunity_id');
    let eligibility = null;
    let contact = null;
    let run = null;
    if (decision === 'APPROVED') {
      eligibility = await assertOpportunityEligible({
        store, scoring: opportunities.scoring, opportunityId: message.opportunity_id, allowInOutreach: true,
      });
      if (eligibility.scoring_run_id !== message.scoring_run_id
        || eligibility.scoring_fingerprint !== message.scoring_fingerprint) {
        throw err.conflict('scoring changed since draft; edit/refresh the message before approval');
      }
      const bindings = await validateMessageBindings(message, { requireTemplateCurrent: true });
      if (bindings.reasons.length) {
        throw err.conflict(`message bindings are stale: ${bindings.reasons.join(', ')}`);
      }
      contact = bindings.contact;
      const suppressed = await suppressions.isSuppressed(contact);
      if (suppressed.suppressed) {
        throw err.conflict(`recipient is suppressed (${suppressed.matched.map((r) => r.reason).join(', ')})`);
      }
      if (!config.outreachUnsubscribeSecret) {
        throw err.disabled('AUTOPILOT_OUTREACH_UNSUBSCRIBE_SECRET is not configured; approval fails closed');
      }
      if (message.created_by === actorInfo.actor && !config.outreachSelfApprovalAllowed) {
        throw err.forbidden('self-approval of an outreach message is not allowed');
      }
      run = eligibility.run;
      if (!run) throw err.conflict('scoring run is missing');
    } else {
      // Rejection records the exact snapshot that was rejected, even if the
      // message bindings or scoring have since become stale. It never sends.
      if (!message.contact_id) throw err.validation('message has no contact_id');
      contact = await contacts.getRaw(message.contact_id);
      run = message.scoring_run_id
        ? await store.get('opportunity_score_runs', message.scoring_run_id) : null;
      if (!run) throw err.conflict('scoring run is missing for rejected message snapshot');
    }
    const templateVersion = message.template_version_id
      ? await store.get('outreach_template_versions', message.template_version_id) : null;
    return {
      message_id: message.id,
      message_version: message.message_version,
      contact_id: contact.id,
      recipient_hash: message.recipient_hash,
      opportunity_id: message.opportunity_id,
      scoring_run_id: run.id,
      scoring_fingerprint: run.input_fingerprint,
      scoring_model_version: run.model_version,
      template_id: message.template_id || null,
      template_version_id: message.template_version_id || null,
      template_checksum: message.template_checksum || templateVersion?.checksum || null,
      subject_hash: message.subject_hash,
      body_hash: message.body_hash,
      content_hash: message.content_hash,
      article_id: message.article_id || null,
      article_version: message.article_id ? message.article_version : null,
      article_snapshot_hash: message.article_id ? message.article_snapshot_hash : null,
      decision,
      reviewer: actorInfo.actor,
      reviewer_role: 'reviewer',
      notes: notes ? String(notes).trim().slice(0, 2000) : null,
      decided_at: nowIso(now),
    };
  }

  async function approveMessage(id, { actor, role = null, notes = null } = {}) {
    return atomic(async () => {
      const actorInfo = await resolveApprovalActor({ actor, role });
      let message = await store.get('outreach_messages', id);
      if (!message) throw err.notFound('outreach message');
      if (message.status !== 'pending_approval') {
        if (message.status === 'draft') {
          throw err.conflict('message must be submitted for approval before reviewer approval');
        }
        throw err.conflict(`message is ${message.status}; approval requires pending_approval`);
      }
      const fields = await buildApprovalFields(message, actorInfo, 'APPROVED', notes);
      const result = await store.insertIfAbsent('outreach_message_approvals', fields, [
        'tenant_id', 'message_id', 'message_version', 'recipient_hash',
        'subject_hash', 'body_hash', 'decision',
      ]);
      const approval = result.row;
      const priorInvalidation = (await store.select('outreach_message_approval_invalidations', {
        where: [['approval_id', 'eq', approval.id]], limit: 1,
      }))[0];
      if (priorInvalidation) {
        throw err.conflict(
          'prior approval for this message version was invalidated; edit the message to a new version before re-approval',
        );
      }
      if (approval.opportunity_id !== message.opportunity_id
        || approval.scoring_run_id !== message.scoring_run_id
        || approval.scoring_fingerprint !== message.scoring_fingerprint) {
        throw err.conflict('approval snapshot does not match the current message');
      }
      message = await store.update('outreach_messages', id, {
        status: 'approved',
        approval_id: approval.id,
        approved_by: actorInfo.actor,
        approved_at: approval.decided_at,
        failure_code: null,
        failure_reason: null,
        updated_by: actorInfo.actor,
      });
      if (result.inserted) {
        await recordRelationship(message, 'approved', actorInfo.actor, {
          approval_id: approval.id, message_version: message.message_version,
        });
        await log('outreach_message', id, 'approve', actorInfo.actor, 'ok', {
          approval_id: approval.id, message_version: message.message_version,
          scoring_fingerprint: approval.scoring_fingerprint,
        });
      }
      return {
        ...approval,
        status: message.status,
        message,
        deduplicated: !result.inserted,
      };
    });
  }

  async function rejectMessage(id, { actor, role = null, reason = null, notes = null } = {}) {
    return atomic(async () => {
      const actorInfo = await resolveApprovalActor({ actor, role });
      const message = await store.get('outreach_messages', id);
      if (!message) throw err.notFound('outreach message');
      if (!['draft', 'pending_approval'].includes(message.status)) {
        throw err.conflict(`message is ${message.status}; rejection requires draft or pending_approval`);
      }
      const cleanNotes = cleanReason(notes ?? reason, 'rejected by reviewer');
      const fields = await buildApprovalFields(message, actorInfo, 'REJECTED', cleanNotes);
      const result = await store.insertIfAbsent('outreach_message_approvals', fields, [
        'tenant_id', 'message_id', 'message_version', 'recipient_hash',
        'subject_hash', 'body_hash', 'decision',
      ]);
      const approval = result.row;
      const updated = await store.update('outreach_messages', id, {
        status: 'rejected',
        approval_id: null,
        approved_by: null,
        approved_at: null,
        failure_reason: cleanNotes,
        failure_code: 'REJECTED',
        updated_by: actorInfo.actor,
      });
      if (result.inserted) {
        await recordRelationship(updated, 'rejected', actorInfo.actor, { approval_id: approval.id });
        await log('outreach_message', id, 'reject', actorInfo.actor, 'ok', { approval_id: approval.id });
      }
      return { ...approval, status: updated.status, message: updated, deduplicated: !result.inserted };
    });
  }

  async function approvalValidity(message, { actor = 'system' } = {}) {
    const reasons = [];
    if (!message.approval_id) {
      reasons.push('approval_missing');
      const binding = await validateMessageBindings(message, { requireTemplateCurrent: true });
      reasons.push(...binding.reasons);
      return { valid: false, reasons, approval: null, contact: binding.contact };
    }
    const approval = await store.get('outreach_message_approvals', message.approval_id);
    if (!approval) {
      reasons.push('approval_row_missing');
      return { valid: false, reasons, approval: null, contact: null };
    }
    if (approval.decision !== 'APPROVED') reasons.push('approval_decision_not_approved');
    const invalidation = (await store.select('outreach_message_approval_invalidations', {
      where: [['approval_id', 'eq', approval.id]], limit: 1,
    }))[0];
    if (invalidation) reasons.push('approval_invalidated');
    const binding = await validateMessageBindings(message, { requireTemplateCurrent: true });
    reasons.push(...binding.reasons);
    if (approval.message_id !== message.id) reasons.push('approval_message_mismatch');
    if (approval.message_version !== message.message_version) reasons.push('approval_message_version_mismatch');
    if (approval.recipient_hash !== message.recipient_hash) reasons.push('approval_recipient_mismatch');
    if (approval.subject_hash !== message.subject_hash) reasons.push('approval_subject_mismatch');
    if (approval.body_hash !== message.body_hash) reasons.push('approval_body_mismatch');
    if (approval.content_hash !== message.content_hash) reasons.push('approval_content_mismatch');
    if (approval.opportunity_id !== message.opportunity_id) reasons.push('approval_opportunity_mismatch');
    if (approval.scoring_run_id !== message.scoring_run_id) reasons.push('approval_scoring_run_mismatch');
    if (approval.scoring_fingerprint !== message.scoring_fingerprint) reasons.push('approval_scoring_fingerprint_mismatch');
    if ((approval.template_version_id || null) !== (message.template_version_id || null)) {
      reasons.push('approval_template_version_mismatch');
    }
    if ((approval.article_id || null) !== (message.article_id || null)
      || (approval.article_version || null) !== (message.article_version || null)
      || (approval.article_snapshot_hash || null) !== (message.article_snapshot_hash || null)) {
      reasons.push('approval_article_binding_mismatch');
    }
    const eligibility = await evaluateOpportunity({
      store, scoring: opportunities.scoring,
      opportunityId: message.opportunity_id, allowInOutreach: true,
    });
    if (!eligibility.eligible) reasons.push(...eligibility.reasons.map((r) => `scoring:${r}`));
    if (eligibility.scoring_run_id && eligibility.scoring_run_id !== approval.scoring_run_id) {
      reasons.push('scoring_run_changed_after_approval');
    }
    if (eligibility.scoring_fingerprint && eligibility.scoring_fingerprint !== approval.scoring_fingerprint) {
      reasons.push('scoring_fingerprint_changed_after_approval');
    }
    if (approval.article_id) {
      const article = await store.get('research_articles', approval.article_id);
      if (!article) reasons.push('article_missing');
      else {
        if (article.article_version !== approval.article_version) reasons.push('article_version_changed_after_approval');
        if (articleSnapshotHash(article) !== approval.article_snapshot_hash) {
          reasons.push('article_content_changed_after_approval');
        }
      }
    }
    if (reasons.length && approval && approval.decision === 'APPROVED' && !invalidation) {
      await invalidateApprovalsForMessage(message, {
        reasonCode: reasons[0].toUpperCase(),
        reason: `approval no longer valid: ${reasons.join(', ')}`,
        actor,
        statusOnInvalidate: 'approval_invalidated',
      });
      await log('outreach_message', message.id, 'approval_invalidated', actor, 'blocked', {
        reasons,
      });
    }
    return {
      valid: reasons.length === 0,
      reasons,
      approval,
      contact: binding.contact,
      hashes: binding.hashes,
    };
  }

  async function invalidateApproval(messageId, { reason = 'approval revoked', actor = 'system', reasonCode = 'manual_invalidation' } = {}) {
    return atomic(async () => {
      const message = await store.get('outreach_messages', messageId);
      if (!message) throw err.notFound('outreach message');
      const result = await invalidateApprovalsForMessage(message, {
        reasonCode, reason, actor, statusOnInvalidate: 'draft',
      });
      await log('outreach_message', messageId, 'invalidate_approval', actor, 'ok', {
        reason_code: reasonCode,
      });
      return result;
    });
  }

  // -------------------------------------------------------------------------
  // Delivery controls
  // -------------------------------------------------------------------------
  async function checkDeliveryControls(message, { campaign = null } = {}) {
    const c = campaign || await store.get('outreach_campaigns', message.campaign_id);
    if (!c) throw err.notFound('campaign');
    if (c.status !== 'active') throw err.conflict(`campaign is ${c.status}; delivery requires active campaign`);
    const t = now();
    const dayStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())).toISOString();
    const tenantLimit = Number(config.outreachTenantDailyLimit);
    const campaignLimit = c.daily_limit === null || c.daily_limit === undefined
      ? Number(config.outreachCampaignDailyLimit) : Number(c.daily_limit);
    const cooldownHours = c.domain_cooldown_hours === null || c.domain_cooldown_hours === undefined
      ? Number(config.outreachDomainCooldownHours) : Number(c.domain_cooldown_hours);
    const todayWhere = (extra = []) => [
      ['status', 'in', SENT_STATUSES],
      ['sent_at', 'gte', dayStart],
      ...extra,
    ];
    const tenantSent = await store.count('outreach_messages', { where: todayWhere() });
    if (tenantLimit <= 0 || tenantSent >= tenantLimit) {
      throw err.conflict(`tenant daily delivery limit reached (${tenantSent}/${tenantLimit})`);
    }
    const campaignSent = await store.count('outreach_messages', {
      where: todayWhere([['campaign_id', 'eq', message.campaign_id]]),
    });
    if (campaignLimit <= 0 || campaignSent >= campaignLimit) {
      throw err.conflict(`campaign daily delivery limit reached (${campaignSent}/${campaignLimit})`);
    }
    if (cooldownHours > 0 && message.recipient_domain) {
      const cutoff = new Date(t.getTime() - cooldownHours * 3600 * 1000).toISOString();
      const recentDomain = await store.count('outreach_messages', {
        where: [
          ['recipient_domain', 'eq', message.recipient_domain],
          ['status', 'in', SENT_STATUSES],
          ['sent_at', 'gte', cutoff],
          ['id', 'neq', message.id],
        ],
      });
      if (recentDomain > 0) {
        throw err.conflict(`recipient domain cooldown active (${cooldownHours}h)`);
      }
    }
    return { tenantSent, campaignSent, cooldownHours };
  }

  async function deliveryEvent(message, {
    provider, providerEventId, eventType, occurredAt = null, signatureVerified = false,
    actor = 'system', metadata = {},
  }) {
    const payloadHash = sha256({
      message_id: message.id,
      provider,
      provider_event_id: providerEventId,
      event_type: eventType,
    });
    const result = await store.insertIfAbsent('outreach_delivery_events', {
      message_id: message.id,
      campaign_id: message.campaign_id || null,
      provider,
      provider_event_id: providerEventId,
      event_type: eventType,
      occurred_at: occurredAt && Number.isFinite(Date.parse(occurredAt))
        ? new Date(occurredAt).toISOString() : nowIso(now),
      received_at: nowIso(now),
      payload_hash: payloadHash,
      signature_verified: Boolean(signatureVerified),
      actor: typeof actor === 'string' && actor.trim() ? actor.trim() : 'system',
      metadata: sanitizeMetadata(metadata),
    }, ['tenant_id', 'provider', 'provider_event_id']);
    return result;
  }

  function messageDeliveryMetadata() {
    return {
      sender: config.brandName || null,
      purpose: 'editorial_resource_suggestion',
    };
  }

  async function deliverWithAdapter(message, approval, {
    event = null, actor = 'system',
  } = {}) {
    const senderAdapter = assertSendingEnabled(resolution);
    const contact = await contacts.getRaw(message.contact_id);
    if (!contact) throw new PermanentJobError('contact not found for approved message', {
      code: 'RESOURCE_NOT_FOUND',
    });
    let plaintext;
    try {
      plaintext = contacts.decrypt(contact);
    } catch (e) {
      throw new PermanentJobError(`recipient decryption failed: ${e.message}`, {
        code: 'CONTACT_DECRYPTION_FAILED',
      });
    }
    const idempotencyKey = event?.idempotency_key
      || message.idempotency_key
      || `outreach-send:${message.id}:v${message.message_version}:${approval.id}`;
    const options = {
      idempotency_key: idempotencyKey,
      message_id: message.id,
      recipient_hash: message.recipient_hash,
      correlation_id: event?.id || null,
      provider: resolution.provider,
      metadata: messageDeliveryMetadata(),
    };
    const origin = String(config.siteOrigin || 'https://example.com').replace(/\/+$/, '');
    const token = unsubscribeToken(message, contact);
    const unsubUrl = token
      ? `${origin}/api/outreach/unsubscribe?token=${encodeURIComponent(token)}`
      : `${origin}/api/outreach/unsubscribe`;
    const headers = {
      'List-Unsubscribe': `<${unsubUrl}>`,
    };
    if (token) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    const result = await senderAdapter.send({
      to: plaintext,
      from_name: config.brandName || null,
      subject: message.subject,
      body: message.body,
      headers,
    }, options);
    return { result: result || {}, idempotencyKey, provider: resolution.provider || senderAdapter.provider || 'unknown' };
  }

  async function markSent(message, approval, result, provider, idempotencyKey, actor, event = null) {
    const providerRef = result?.provider_message_id || result?.ref || result?.id || null;
    const tIso = nowIso(now);
    const updated = await store.update('outreach_messages', message.id, {
      status: 'sent',
      sent_at: message.sent_at || tIso,
      provider_ref: providerRef,
      delivery_status: result?.delivery_state || 'accepted',
      failure_code: null,
      failure_reason: null,
      attempt_count: Number(message.attempt_count || 0),
      last_attempt_at: tIso,
      sending_started_at: message.sending_started_at || tIso,
      updated_by: actor,
    });
    const eventId = event?.id || idempotencyKey;
    await deliveryEvent(updated, {
      provider,
      providerEventId: `accepted:${eventId}`,
      eventType: 'accepted',
      actor,
      metadata: {
        provider_message_id: providerRef,
        idempotency_key: idempotencyKey,
        idempotent_replay: Boolean(result?.idempotent_replay),
      },
    });
    await recordRelationship(updated, 'sent', actor, {
      provider, provider_message_id: providerRef,
    });
    await log('outreach_message', message.id, 'sent', actor, 'ok', {
      approval_id: approval.id, provider,
    });
    if (updated.opportunity_id) {
      const opp = await store.get('opportunities', updated.opportunity_id);
      if (opp?.status === 'approved') {
        await opportunities.transition(opp.id, 'in_outreach', { actor });
      }
    }
    return updated;
  }

  async function handleProviderFailure(message, error, {
    provider, event = null, actor = 'system', approval = null,
  }) {
    const classified = classifyProviderError(error);
    const tIso = nowIso(now);
    const attemptId = event ? `${event.id}:${event.attempts || 1}` : `${message.id}:${message.message_version}`;
    if (classified.errorClass === 'rate_limited' || classified.errorClass === 'temporary_unavailable') {
      throw new RetryableJobError(classified.message, {
        code: `PROVIDER_${classified.errorClass.toUpperCase()}`,
        retryAfterMs: classified.retryAfterMs || null,
      });
    }
    if (classified.errorClass === 'ambiguous_delivery') {
      const updated = await store.update('outreach_messages', message.id, {
        status: 'delivery_unknown',
        delivery_status: 'unknown',
        failure_code: 'AMBIGUOUS_DELIVERY',
        failure_reason: classified.message.slice(0, 500),
        attempt_count: Number(message.attempt_count || 0),
        last_attempt_at: tIso,
        updated_by: actor,
      });
      await deliveryEvent(updated, {
        provider,
        providerEventId: `delivery_unknown:${attemptId}`,
        eventType: 'delivery_unknown',
        actor,
        metadata: { error_class: classified.errorClass, provider_message_id: classified.providerMessageId },
      });
      await recordRelationship(updated, 'delivery_unknown', actor, {
        error_class: classified.errorClass,
      });
      await log('outreach_message', message.id, 'delivery_unknown', actor, 'unknown', {
        error_class: classified.errorClass,
      });
      return { status: 'delivery_unknown', delivery_unknown: true, message: updated };
    }

    // Permanent provider failures and recipient-invalid errors are terminal for
    // this message; they never become an automatic blind resend.
    const recipientInvalid = classified.errorClass === 'recipient_invalid';
    const updated = await store.update('outreach_messages', message.id, {
      status: 'failed',
      delivery_status: recipientInvalid ? 'invalid_recipient' : 'failed',
      failure_code: recipientInvalid ? 'RECIPIENT_INVALID' : `PROVIDER_${classified.errorClass.toUpperCase()}`,
      failure_reason: classified.message.slice(0, 500),
      attempt_count: Number(message.attempt_count || 0),
      last_attempt_at: tIso,
      updated_by: actor,
    });
    if (recipientInvalid) {
      await suppressions.add({
        email_hash: message.recipient_hash,
        email_domain: message.recipient_domain,
        reason: 'invalid_recipient',
        source: 'provider_rejection',
        campaign_id: message.campaign_id,
        message_id: message.id,
        occurred_at: tIso,
        evidence: { provider, error_class: classified.errorClass },
      }, { actor });
      await contacts.setStatusByHash(message.recipient_hash, 'invalid', {
        actor, reason: 'provider_recipient_invalid',
      });
    }
    await deliveryEvent(updated, {
      provider,
      providerEventId: `failed:${attemptId}`,
      eventType: 'failed',
      actor,
      metadata: { error_class: classified.errorClass, provider_message_id: classified.providerMessageId },
    });
    await recordRelationship(updated, 'failed', actor, { error_class: classified.errorClass });
    await log('outreach_message', message.id, 'failed', actor, 'error', {
      error_class: classified.errorClass, approval_id: approval?.id || null,
    });
    return { status: 'failed', failed: true, error: classified, message: updated };
  }

  function rejectionAfterCommit(message) {
    const error = err.conflict(message);
    error.commitBeforeThrow = true;
    return error;
  }

  async function evaluateForSend(message, { actor, forDispatch = false } = {}) {
    const validity = await approvalValidity(message, { actor });
    if (!validity.valid) {
      const reason = `approval is not valid: ${validity.reasons.join(', ')}`;
      if (forDispatch) {
        throw new PermanentJobError(reason, { code: 'APPROVAL_INVALID' });
      }
      // Persist the invalidation written by approvalValidity before refusing.
      throw rejectionAfterCommit(reason);
    }
    const contact = validity.contact;
    const suppressed = await suppressions.isSuppressed(contact);
    if (suppressed.suppressed) {
      const reasons = suppressed.matched.map((s) => s.reason).join(', ');
      const updated = await store.update('outreach_messages', message.id, {
        status: 'suppressed',
        failure_code: 'RECIPIENT_SUPPRESSED',
        failure_reason: `recipient is suppressed: ${reasons}`,
        updated_by: actor,
      });
      await deliveryEvent(updated, {
        provider: 'internal',
        providerEventId: `suppressed:${message.id}:${message.message_version}`,
        eventType: 'suppressed',
        actor,
        metadata: { reason: reasons },
      });
      await recordRelationship(updated, 'suppressed', actor, { reasons });
      if (forDispatch) return { blocked: true, reason: 'suppressed', message: updated };
      throw rejectionAfterCommit(`recipient is suppressed (${reasons})`);
    }
    return { blocked: false, validity, contact };
  }

  async function sendMessage(id, { actor } = {}) {
    return atomic(async () => {
      if (typeof actor !== 'string' || !actor.trim()) throw err.unauthorized('authenticated actor required');
      const message = await store.get('outreach_messages', id);
      if (!message) throw err.notFound('outreach message');
      if (message.status !== 'approved') {
        if (message.status === 'queued') throw err.conflict('message is already queued for delivery');
        throw err.conflict(`message is ${message.status}; sending requires a human-approved message`);
      }
      // Sending configuration is checked before any state mutation.
      assertSendingEnabled(resolution);
      const checked = await evaluateForSend(message, { actor: actor.trim() });
      if (checked.blocked) throw err.conflict('recipient is suppressed');
      const campaign = await store.get('outreach_campaigns', message.campaign_id);
      await checkDeliveryControls(message, { campaign });

      if (!outbox) throw err.disabled('outbox service is not configured; sending fails closed');
      const approval = checked.validity.approval;
      const idempotencyKey = `outreach-send:${message.id}:v${message.message_version}:${approval.id}`;
      const queuedAt = nowIso(now);
      const rows = await store.updateWhere('outreach_messages', [
        ['id', 'eq', message.id],
        ['status', 'eq', 'approved'],
        ['message_version', 'eq', message.message_version],
        ['approval_id', 'eq', approval.id],
      ], {
        status: 'queued',
        queued_at: queuedAt,
        idempotency_key: idempotencyKey,
        updated_by: actor.trim(),
      });
      if (rows.length !== 1) {
        throw err.conflict('message changed concurrently or was already queued');
      }
      const queued = rows[0];
      const enqueued = await outbox.enqueue({
        event_type: 'outreach.email.send',
        aggregate_type: 'outreach_message',
        aggregate_id: queued.id,
        idempotency_key: idempotencyKey,
        payload: {
          schema_version: 1,
          message_id: queued.id,
          approval_id: approval.id,
          message_version: queued.message_version,
          contact_id: queued.contact_id,
          campaign_id: queued.campaign_id,
          opportunity_id: queued.opportunity_id,
          recipient_hash: queued.recipient_hash,
          idempotency_key: idempotencyKey,
        },
        actor: actor.trim(),
      });
      const updatedRows = await store.updateWhere('outreach_messages', [
        ['id', 'eq', queued.id],
        ['status', 'eq', 'queued'],
      ], {
        outbox_event_id: enqueued.event.id,
        updated_by: actor.trim(),
      });
      const updated = updatedRows[0] || queued;
      await recordRelationship(updated, 'queued', actor, {
        outbox_event_id: enqueued.event.id,
        idempotency_key: idempotencyKey,
      });
      await log('outreach_message', id, 'queued', actor, 'ok', {
        outbox_event_id: enqueued.event.id,
        idempotency_key: idempotencyKey,
        deduplicated: enqueued.deduplicated,
      });
      return {
        ...updated,
        outbox_event: enqueued.event,
        outbox_deduplicated: enqueued.deduplicated,
      };
    });
  }

  async function dispatchOutboxSend(event, { actor = null } = {}) {
    const workerActor = actor || event.actor || 'outbox-worker';
    const payload = event?.payload || {};
    if (payload.schema_version !== 1) {
      throw new PermanentJobError('unsupported outreach send payload schema_version', {
        code: 'PAYLOAD_INVALID',
      });
    }
    for (const field of ['message_id', 'approval_id', 'recipient_hash']) {
      if (typeof payload[field] !== 'string' || !payload[field].trim()) {
        throw new PermanentJobError(`outreach send payload missing ${field}`, {
          code: 'PAYLOAD_INVALID',
        });
      }
    }
    const message = await store.get('outreach_messages', payload.message_id);
    if (!message) {
      throw new PermanentJobError('message not found for outreach send event', {
        code: 'RESOURCE_NOT_FOUND',
      });
    }
    if (SKIP_DISPATCH_STATUSES.has(message.status)) {
      // Already terminal, cancelled, suppressed or invalidated: a stale queued
      // event becomes a no-op and never sends again.
      return { skipped: true, reason: `message already ${message.status}`, message_id: message.id };
    }
    if (!['queued', 'sending'].includes(message.status)) {
      throw new PermanentJobError(`message is ${message.status}; outbox send refused`, {
        code: 'MESSAGE_NOT_QUEUED',
      });
    }
    if (message.approval_id !== payload.approval_id
      || Number(message.message_version) !== Number(payload.message_version)
      || message.recipient_hash !== payload.recipient_hash) {
      const updated = await store.update('outreach_messages', message.id, {
        status: 'failed',
        failure_code: 'PAYLOAD_BINDING_MISMATCH',
        failure_reason: 'outbox payload no longer matches the message binding',
        updated_by: workerActor,
      });
      return { blocked: true, reason: 'binding_mismatch', message: updated };
    }
    try {
      assertSendingEnabled(resolution);
    } catch (e) {
      throw new PermanentJobError(e.message, { code: 'SENDING_DISABLED' });
    }
    let checked;
    try {
      checked = await evaluateForSend(message, { actor: workerActor, forDispatch: true });
    } catch (e) {
      if (e instanceof PermanentJobError) {
        const latest = await store.get('outreach_messages', message.id) || message;
        const nextStatus = ['approval_invalidated', 'failed'].includes(latest.status)
          ? latest.status
          : latest.status === 'queued' ? 'approval_invalidated' : latest.status;
        const updated = await store.update('outreach_messages', message.id, {
          status: nextStatus,
          failure_code: 'APPROVAL_INVALID',
          failure_reason: e.message.slice(0, 500),
          updated_by: workerActor,
        });
        return { blocked: true, reason: 'approval_invalid', message: updated };
      }
      throw e;
    }
    if (checked.blocked) {
      return { blocked: true, reason: checked.reason, message: checked.message };
    }
    const campaign = await store.get('outreach_campaigns', message.campaign_id);
    try {
      await checkDeliveryControls(message, { campaign });
    } catch (e) {
      if (e?.code === 'CONFLICT') {
        // Daily caps and domain cooldowns are temporary: retry the outbox event
        // instead of dead-lettering the message.
        throw new RetryableJobError(e.message, {
          code: 'DELIVERY_LIMIT_REACHED', retryAfterMs: 60_000,
        });
      }
      throw e;
    }
    const sending = await store.update('outreach_messages', message.id, {
      status: 'sending',
      sending_started_at: message.sending_started_at || nowIso(now),
      last_attempt_at: nowIso(now),
      attempt_count: Number(message.attempt_count || 0) + 1,
      updated_by: workerActor,
    });
    let delivered;
    try {
      delivered = await deliverWithAdapter(sending, checked.validity.approval, {
        event, actor: workerActor,
      });
    } catch (e) {
      if (e instanceof PermanentJobError) {
        const updated = await store.update('outreach_messages', message.id, {
          status: 'failed',
          failure_code: e.code || 'DELIVERY_REFUSED',
          failure_reason: e.message.slice(0, 500),
          delivery_status: 'failed',
          updated_by: workerActor,
        });
        await deliveryEvent(updated, {
          provider: resolution.provider || 'unknown',
          providerEventId: `failed:${event.id}:${event.attempts || 1}`,
          eventType: 'failed',
          actor: workerActor,
          metadata: { code: e.code || 'DELIVERY_REFUSED' },
        });
        await recordRelationship(updated, 'failed', workerActor, { code: e.code || null });
        return { status: 'failed', failed: true, error: e, message: updated };
      }
      const handled = await handleProviderFailure(sending, e, {
        provider: resolution.provider || 'unknown',
        event, actor: workerActor, approval: checked.validity.approval,
      });
      return handled;
    }
    const updated = await markSent(
      sending, checked.validity.approval, delivered.result, delivered.provider,
      delivered.idempotencyKey, workerActor, event,
    );
    return {
      status: 'sent', delivered: true, provider_message_id: updated.provider_ref, message: updated,
    };
  }

  async function cancelMessage(id, { actor, reason = null } = {}) {
    return atomic(async () => {
      const message = await store.get('outreach_messages', id);
      if (!message) throw err.notFound('outreach message');
      if (!['draft', 'pending_approval', 'approved', 'queued', 'approval_invalidated'].includes(message.status)) {
        throw err.conflict(`message is ${message.status}; cannot cancel`);
      }
      const updated = await store.update('outreach_messages', id, {
        status: 'cancelled',
        approval_id: null,
        failure_code: 'CANCELLED',
        failure_reason: cleanReason(reason, 'cancelled by operator'),
        updated_by: actor,
      });
      await recordRelationship(updated, 'cancelled', actor, { reason: reason || null });
      await log('outreach_message', id, 'cancel', actor, 'ok', { reason: reason || null });
      return updated;
    });
  }

  async function markReplied(id, { actor = 'system', occurredAt = null, metadata = {} } = {}) {
    return atomic(async () => {
      const message = await store.get('outreach_messages', id);
      if (!message) throw err.notFound('outreach message');
      if (!['sent', 'delivered', 'replied'].includes(message.status)) {
        throw err.conflict(`message is ${message.status}; marking replied requires sent/delivered`);
      }
      if (message.status === 'replied') {
        const existingEvent = (await store.select('outreach_delivery_events', {
          where: [['message_id', 'eq', id], ['event_type', 'eq', 'replied']],
          orderBy: [['occurred_at', 'asc']], limit: 1,
        }))[0] || null;
        return { message, event: existingEvent, deduplicated: true };
      }
      const updated = await store.update('outreach_messages', id, {
        status: 'replied',
        replied_at: message.replied_at || (occurredAt || nowIso(now)),
        updated_by: actor,
      });
      const event = await deliveryEvent(updated, {
        provider: 'internal',
        providerEventId: `replied:${updated.id}:${updated.message_version}`,
        eventType: 'replied',
        occurredAt: occurredAt || nowIso(now),
        actor,
        metadata,
      });
      await recordRelationship(updated, 'replied', actor, sanitizeMetadata(metadata));
      await log('outreach_message', id, 'replied', actor, 'ok', {});
      return { message: updated, event: event.row, deduplicated: !event.inserted };
    });
  }

  // -------------------------------------------------------------------------
  // Public webhook / unsubscribe token handling
  // -------------------------------------------------------------------------
  async function processUnsubscribeToken(token, { actor = 'unsubscribe-link' } = {}) {
    return atomic(async () => {
      if (!config.outreachUnsubscribeSecret) {
        throw err.disabled('AUTOPILOT_OUTREACH_UNSUBSCRIBE_SECRET is not configured');
      }
      const payload = verifySignedPayload(token, config.outreachUnsubscribeSecret);
      if (payload?.typ !== 'outreach_unsubscribe' || payload?.v !== 1) {
        throw err.validation('unsubscribe token is invalid');
      }
      if (payload.tenant_id !== store.tenantId) {
        throw err.forbidden('unsubscribe token belongs to another tenant');
      }
      const contact = await store.get('outreach_contacts', payload.contact_id);
      if (!contact) throw err.notFound('contact');
      if (payload.email_hash && payload.email_hash !== contact.email_hash) {
        throw err.forbidden('unsubscribe token recipient mismatch');
      }
      const suppressionResult = await suppressions.add({
        email_hash: contact.email_hash,
        email_domain: contact.email_domain,
        reason: 'unsubscribe',
        source: 'signed_unsubscribe_link',
        campaign_id: payload.campaign_id || null,
        message_id: payload.message_id || null,
        occurred_at: nowIso(now),
        evidence: { token_kind: 'outreach_unsubscribe', contact_id: contact.id },
      }, { actor });
      await store.update('outreach_contacts', contact.id, {
        status: 'unsubscribed', updated_by: actor,
      });
      let message = payload.message_id ? await store.get('outreach_messages', payload.message_id) : null;
      if (message) {
        const nextStatus = ['sent', 'delivered', 'replied'].includes(message.status)
          ? 'unsubscribed'
          : ['queued', 'sending', 'approved', 'pending_approval'].includes(message.status)
            ? 'suppressed' : message.status;
        message = await store.update('outreach_messages', message.id, {
          status: nextStatus,
          unsubscribed_at: message.unsubscribed_at || nowIso(now),
          failure_code: nextStatus === 'suppressed' ? 'UNSUBSCRIBED_BEFORE_DELIVERY' : message.failure_code,
          updated_by: actor,
        });
        await deliveryEvent(message, {
          provider: 'internal',
          providerEventId: `unsubscribed:${message.id}:${message.message_version}`,
          eventType: 'unsubscribed',
          actor,
          metadata: { source: 'signed_unsubscribe_link' },
        });
        await recordRelationship(message, 'unsubscribed', actor, { source: 'signed_unsubscribe_link' });
      } else {
        await relationships.record({
          contact_id: contact.id, event_type: 'unsubscribed', metadata: { source: 'signed_unsubscribe_link' },
        }, { actor });
      }
      await log('outreach_contact', contact.id, 'unsubscribe', actor, 'ok', {
        suppression_id: suppressionResult.suppression.id,
        deduplicated: suppressionResult.deduplicated,
      });
      return {
        unsubscribed: true,
        contact_id: contact.id,
        message_id: payload.message_id || null,
        suppression_id: suppressionResult.suppression.id,
        deduplicated: suppressionResult.deduplicated,
      };
    });
  }

  async function handleWebhook({
    provider = null, payload, signature, rawBody = null, actor = 'provider-webhook',
  } = {}) {
    return atomic(async () => {
      if (!config.outreachWebhookSecret) {
        throw err.disabled('AUTOPILOT_OUTREACH_WEBHOOK_SECRET is not configured');
      }
      verifyWebhookSignature({
        payload, rawBody, signature, secret: config.outreachWebhookSecret,
      });
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw err.validation('webhook payload must be an object');
      }
      if (payload.tenant_id && payload.tenant_id !== store.tenantId) {
        throw err.forbidden('webhook tenant mismatch');
      }
      const providerName = String(provider || payload.provider || '').trim().toLowerCase();
      if (!providerName) throw err.validation('webhook provider is required');
      const eventType = normalizeWebhookEventType(payload.type || payload.event || payload.event_type);
      const providerEventId = String(
        payload.event_id || payload.id || payload.provider_event_id
        || sha256({
          provider: providerName, eventType,
          message_id: payload.message_id || null,
          provider_message_id: payload.provider_message_id || null,
          occurred_at: payload.occurred_at || payload.timestamp || null,
        }),
      );
      const existing = (await store.select('outreach_delivery_events', {
        where: [['provider', 'eq', providerName], ['provider_event_id', 'eq', providerEventId]], limit: 1,
      }))[0];
      if (existing) return { deduplicated: true, event: existing };
      let message = payload.message_id ? await store.get('outreach_messages', payload.message_id) : null;
      if (!message && payload.provider_message_id) {
        message = (await store.select('outreach_messages', {
          where: [['provider_ref', 'eq', String(payload.provider_message_id)]], limit: 1,
        }))[0] || null;
      }
      if (!message) {
        if (payload.message_id) throw err.notFound('outreach message');
        throw err.validation('webhook payload does not identify a message');
      }
      const occurredAt = payload.occurred_at || payload.timestamp || nowIso(now);
      const inserted = await deliveryEvent(message, {
        provider: providerName,
        providerEventId,
        eventType,
        occurredAt,
        signatureVerified: true,
        actor,
        metadata: {
          provider_message_id: payload.provider_message_id || null,
          bounce_type: payload.bounce_type || null,
          reason: payload.reason || null,
          event_id: providerEventId,
        },
      });
      if (!inserted.inserted) return { deduplicated: true, event: inserted.row };
      const tIso = occurredAt && Number.isFinite(Date.parse(occurredAt))
        ? new Date(occurredAt).toISOString() : nowIso(now);
      let patch = null;
      if (eventType === 'delivered') {
        if (['sent', 'delivered'].includes(message.status)) {
          patch = { status: 'delivered', delivered_at: tIso, delivery_status: 'delivered' };
        } else if (message.status === 'replied') {
          patch = { delivered_at: tIso, delivery_status: 'delivered' };
        } else {
          patch = { delivered_at: tIso, delivery_status: 'delivered' };
        }
      } else if (eventType === 'accepted') {
        patch = { delivery_status: 'accepted' };
      } else if (eventType === 'deferred') {
        patch = { delivery_status: 'deferred', failure_code: 'PROVIDER_DEFERRED' };
      } else if (eventType === 'bounced') {
        patch = {
          status: 'bounced', bounced_at: tIso, delivery_status: 'bounced',
          failure_code: 'HARD_BOUNCE', failure_reason: cleanReason(payload.reason, 'provider reported bounce'),
        };
      } else if (eventType === 'complaint') {
        patch = {
          status: 'complained', delivery_status: 'complaint',
          failure_code: 'SPAM_COMPLAINT', failure_reason: 'provider reported complaint',
        };
      } else if (eventType === 'unsubscribed') {
        patch = {
          status: ['sent', 'delivered', 'replied'].includes(message.status) ? 'unsubscribed' : 'suppressed',
          unsubscribed_at: tIso,
          failure_code: 'UNSUBSCRIBED', failure_reason: 'recipient unsubscribed',
        };
      } else if (eventType === 'replied') {
        patch = { status: 'replied', replied_at: tIso, delivery_status: 'replied' };
      } else if (eventType === 'failed') {
        patch = {
          status: ['delivered', 'replied'].includes(message.status) ? message.status : 'failed',
          delivery_status: 'failed',
          failure_code: 'PROVIDER_FAILED', failure_reason: cleanReason(payload.reason, 'provider reported failure'),
        };
      } else if (eventType === 'delivery_unknown') {
        patch = { status: 'delivery_unknown', delivery_status: 'unknown', failure_code: 'AMBIGUOUS_DELIVERY' };
      }
      let updated = message;
      if (patch) {
        updated = await store.update('outreach_messages', message.id, {
          ...patch, updated_by: actor,
        });
      }
      if (eventType === 'bounced') {
        await suppressions.add({
          email_hash: message.recipient_hash,
          email_domain: message.recipient_domain,
          reason: 'hard_bounce',
          source: 'provider_webhook',
          campaign_id: message.campaign_id,
          message_id: message.id,
          occurred_at: tIso,
          evidence: { provider: providerName, event_id: providerEventId, bounce_type: payload.bounce_type || 'hard' },
        }, { actor });
        await contacts.setStatusByHash(message.recipient_hash, 'bounced', { actor, reason: 'hard_bounce' });
      } else if (eventType === 'complaint') {
        await suppressions.add({
          email_hash: message.recipient_hash,
          email_domain: message.recipient_domain,
          reason: 'complaint',
          source: 'provider_webhook',
          campaign_id: message.campaign_id,
          message_id: message.id,
          occurred_at: tIso,
          evidence: { provider: providerName, event_id: providerEventId },
        }, { actor });
      } else if (eventType === 'unsubscribed') {
        await suppressions.add({
          email_hash: message.recipient_hash,
          email_domain: message.recipient_domain,
          reason: 'unsubscribe',
          source: 'provider_webhook',
          campaign_id: message.campaign_id,
          message_id: message.id,
          occurred_at: tIso,
          evidence: { provider: providerName, event_id: providerEventId },
        }, { actor });
        await contacts.setStatusByHash(message.recipient_hash, 'unsubscribed', {
          actor, reason: 'provider_unsubscribe',
        });
      }
      await recordRelationship(updated, eventType, actor, {
        provider: providerName, provider_event_id: providerEventId,
      });
      await log('outreach_message', message.id, `webhook_${eventType}`, actor, 'ok', {
        provider: providerName, provider_event_id: providerEventId,
      });
      return {
        deduplicated: false,
        event: inserted.row,
        message: updated,
        event_type: eventType,
      };
    });
  }

  async function recordBacklinkVerified(result) {
    return atomic(async () => {
      const backlink = result?.backlink || result;
      if (!backlink?.id) return null;
      if (backlink.status !== 'live') return null;
      let opportunity = backlink.opportunity_id
        ? await store.get('opportunities', backlink.opportunity_id) : null;
      if (!opportunity && backlink.source_domain) {
        opportunity = (await store.select('opportunities', {
          where: [['domain', 'eq', backlink.source_domain]], orderBy: [['created_at', 'desc']], limit: 1,
        }))[0] || null;
      }
      if (!opportunity) return null;
      if (opportunity.status === 'approved') {
        opportunity = await opportunities.transition(opportunity.id, 'in_outreach', {
          actor: 'system:backlink-verified',
        });
      }
      if (opportunity.status === 'in_outreach') {
        opportunity = await opportunities.transition(opportunity.id, 'won', {
          actor: 'system:backlink-verified',
        });
      }
      const message = (await store.select('outreach_messages', {
        where: [['opportunity_id', 'eq', opportunity.id]], orderBy: [['created_at', 'desc']], limit: 1,
      }))[0] || null;
      const event = await relationships.record({
        contact_id: message?.contact_id || null,
        opportunity_id: opportunity.id,
        campaign_id: message?.campaign_id || null,
        message_id: message?.id || null,
        backlink_id: backlink.id,
        event_type: 'backlink_verified',
        metadata: {
          source_url: backlink.source_url,
          target_url: backlink.target_url,
          rel_type: backlink.rel_type || null,
          opportunity_status: opportunity.status,
        },
      }, { actor: 'system:backlink-verified' });
      await log('backlink', backlink.id, 'verified_relationship', 'system:backlink-verified', 'ok', {
        opportunity_id: opportunity.id, opportunity_status: opportunity.status,
      });
      return { opportunity, event };
    });
  }

  async function readiness() {
    const counts = {
      contacts: await store.count('outreach_contacts'),
      suppressions: await store.count('outreach_suppressions'),
      messages: await store.count('outreach_messages'),
      approvals: await store.count('outreach_message_approvals'),
      delivery_events: await store.count('outreach_delivery_events'),
    };
    return {
      encryption_configured: Boolean(config.contactEncryptionKey),
      hash_configured: Boolean(config.contactHashKey),
      sending_enabled: Boolean(resolution.enabled),
      provider: resolution.provider || null,
      provider_reason: resolution.reason,
      unsubscribe_secret_configured: Boolean(config.outreachUnsubscribeSecret),
      webhook_secret_configured: Boolean(config.outreachWebhookSecret),
      limits: {
        tenant_daily: Number(config.outreachTenantDailyLimit),
        campaign_daily: Number(config.outreachCampaignDailyLimit),
        domain_cooldown_hours: Number(config.outreachDomainCooldownHours),
      },
      counts,
    };
  }

  // Run a service method inside one tenant-scoped transaction. The tx branch
  // invokes the tx-bound service instance so every read/write inside the
  // method (including sub-services and nested calls) shares the transaction.
  function delegating(select, impl) {
    return (...args) => {
      if (store.inTransaction || !transaction || !txService) return impl(...args);
      return transaction(async (txCtx) => {
        try {
          const method = select(txService(txCtx));
          return { ok: true, value: await method(...args) };
        } catch (e) {
          if (e && e.commitBeforeThrow) return { commitError: e };
          throw e;
        }
      }).then((outcome) => {
        if (outcome && outcome.commitError) throw outcome.commitError;
        return outcome && Object.prototype.hasOwnProperty.call(outcome, 'value') ? outcome.value : outcome;
      });
    };
  }

  function wrapFacade(baseService, path, writeMethods) {
    const facade = { ...baseService };
    for (const [name, impl] of Object.entries(writeMethods)) {
      facade[name] = delegating((svc) => {
        const parent = path.reduce((acc, key) => acc[key], svc);
        return parent[name];
      }, impl);
    }
    return facade;
  }

  const contactsFacade = wrapFacade(contacts, ['contacts'], {
    create: (...args) => contacts.create(...args),
    ensureContact: (...args) => contacts.ensureContact(...args),
    update: (...args) => contacts.update(...args),
    markStatus: (...args) => contacts.markStatus(...args),
    setStatusByHash: (...args) => contacts.setStatusByHash(...args),
  });
  const suppressionsFacade = wrapFacade(suppressions, ['suppressions'], {
    add: (...args) => suppressions.add(...args),
  });
  const templatesFacade = wrapFacade(templates, ['templates'], {
    createTemplate: (...args) => templates.createTemplate(...args),
    createVersion: (...args) => templates.createVersion(...args),
    setStatus: (...args) => templates.setStatus(...args),
  });
  const relationshipsFacade = wrapFacade(relationships, ['relationships'], {
    record: (...args) => relationships.record(...args),
  });

  const service = {
    // contacts / suppressions / relationships / analytics
    contacts: contactsFacade,
    suppressions: suppressionsFacade,
    templates: templatesFacade,
    relationships: relationshipsFacade,
    analytics: () => analyticsService.snapshot(),
    readiness,
    createContact: delegating((s) => s.createContact, (input, options) => contacts.create(input, options)),
    ensureContact: delegating((s) => s.ensureContact, (input, options) => contacts.ensureContact(input, options)),
    updateContact: delegating(
      (s) => s.updateContact, (id, patch, options) => contacts.update(id, patch, options),
    ),
    getContact: (id) => contacts.get(id),
    listContacts: (filters) => contacts.list(filters),
    createSuppression: delegating(
      (s) => s.createSuppression, (input, options) => suppressions.add(input, options),
    ),
    listSuppressions: (filters) => suppressions.list(filters),
    checkSuppression: (input) => suppressions.check(input),

    // campaigns
    createCampaign: delegating((s) => s.createCampaign, createCampaign),
    updateCampaign: delegating((s) => s.updateCampaign, updateCampaign),
    getCampaign: (id) => store.get('outreach_campaigns', id),
    listCampaigns: () => store.select('outreach_campaigns', { orderBy: [['created_at', 'asc']] }),

    // templates (governed versions)
    createTemplate: delegating(
      (s) => s.createTemplate, (input, options) => templates.createTemplate(input, options),
    ),
    createTemplateVersion: delegating(
      (s) => s.createTemplateVersion, (id, input, options) => templates.createVersion(id, input, options),
    ),
    setTemplateStatus: delegating(
      (s) => s.setTemplateStatus, (id, status, options) => templates.setStatus(id, status, options),
    ),
    getTemplate: (id) => templates.get(id),
    getTemplateVersion: (id, version) => templates.getVersion(id, version),
    listTemplateVersions: (id) => templates.versions(id),
    listTemplates: () => templates.list(),

    // messages
    draftMessage: delegating((s) => s.draftMessage, draftMessage),
    editMessage: delegating((s) => s.editMessage, editMessage),
    changeRecipient: delegating((s) => s.changeRecipient, changeRecipient),
    submitForApproval: delegating((s) => s.submitForApproval, submitForApproval),
    approveMessage: delegating((s) => s.approveMessage, approveMessage),
    rejectMessage: delegating((s) => s.rejectMessage, rejectMessage),
    invalidateApproval: delegating((s) => s.invalidateApproval, invalidateApproval),
    sendMessage: delegating((s) => s.sendMessage, sendMessage),
    queueMessage: delegating((s) => s.queueMessage, sendMessage),
    cancelMessage: delegating((s) => s.cancelMessage, cancelMessage),
    markReplied: delegating((s) => s.markReplied, markReplied),
    dispatchOutboxSend: delegating((s) => s.dispatchOutboxSend, dispatchOutboxSend),
    handleWebhook: delegating((s) => s.handleWebhook, handleWebhook),
    processUnsubscribeToken: delegating((s) => s.processUnsubscribeToken, processUnsubscribeToken),
    recordBacklinkVerified: delegating((s) => s.recordBacklinkVerified, recordBacklinkVerified),
    approvalValidity: delegating((s) => s.approvalValidity, approvalValidity),
    checkDeliveryControls,

    byId: (id) => store.get('outreach_messages', id),
    listMessages: ({ campaignId = null, campaign_id = null, status = null, contactId = null,
      contact_id = null, opportunityId = null, opportunity_id = null } = {}) => {
      const where = [];
      const cid = campaignId || campaign_id;
      const contact = contactId || contact_id;
      const opp = opportunityId || opportunity_id;
      if (cid) where.push(['campaign_id', 'eq', cid]);
      if (status) where.push(['status', 'eq', status]);
      if (contact) where.push(['contact_id', 'eq', contact]);
      if (opp) where.push(['opportunity_id', 'eq', opp]);
      return store.select('outreach_messages', { where, orderBy: [['created_at', 'asc']] });
    },
    revisions: (id) => store.select('outreach_message_revisions', {
      where: [['message_id', 'eq', id]], orderBy: [['message_version', 'asc']],
    }),
    approvals: (id) => store.select('outreach_message_approvals', {
      where: [['message_id', 'eq', id]], orderBy: [['decided_at', 'asc']],
    }),
    approvalInvalidations: (id) => store.select('outreach_message_approval_invalidations', {
      where: [['message_id', 'eq', id]], orderBy: [['invalidated_at', 'asc']],
    }),
    deliveryEvents: (id) => store.select('outreach_delivery_events', {
      where: [['message_id', 'eq', id]], orderBy: [['occurred_at', 'asc']],
    }),
    timeline: (filters) => relationships.timeline(filters),
    relationshipSummary: (filters) => relationships.summary(filters),

    sendingConfigured: () => Boolean(resolution.enabled),
    senderStatus: () => ({
      enabled: Boolean(resolution.enabled),
      provider: resolution.provider || null,
      reason: resolution.reason || null,
    }),
  };
  return service;
}
