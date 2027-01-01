// P09 outreach governance, privacy, approval immutability, outbox delivery,
// suppression, signed webhooks/unsubscribe and relationship history.
// Synthetic data only: reserved example domains and the test FakeSender.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine, approvedStatistic, governedDraft } from './helpers.mjs';
import { createRouter } from '../src/api/routes.mjs';
import { createOutboxDispatcher } from '../src/worker/outbox-dispatcher.mjs';
import { createFakeSender } from '../src/outreach/providers/fake.mjs';
import {
  encryptEmail, decryptEmail, hashRecipient, verifySignedPayload,
} from '../src/outreach/crypto.mjs';
import { signWebhookPayload } from '../src/outreach/webhooks.mjs';

let targetCounter = 0;
function oppInput(overrides = {}) {
  targetCounter += 1;
  return {
    type: 'resource_page',
    target_page_url: `https://example.org/resources/ai-governance-${targetCounter}`,
    title: 'AI governance resources (synthetic P09 test)',
    contact_email: 'legacy-hint-never-used@example.org',
    relevance: 90, authority_estimate: 70, editorial_fit: 80,
    suggested_anchor: 'إحصائيات حوكمة الذكاء الاصطناعي',
    suggested_target_url: 'https://example.com/research/shadow-ai-statistics/',
    ...overrides,
  };
}

function reviewScore(value = 80) {
  return {
    factors: Object.fromEntries([
      'topical_relevance', 'publisher_trustworthiness', 'real_audience',
      'editorial_quality', 'placement_context', 'target_page_relevance',
    ].map((key) => [key, {
      evidence_class: 'OPERATOR_ESTIMATE',
      raw_value: value,
      normalized_value: value,
      captured_at: new Date().toISOString(),
      explanation: `synthetic review estimate ${value}`,
    }])),
    vetoes: [],
  };
}

async function approvedOpportunity(ctx, overrides = {}) {
  const opp = await ctx.opportunities.create(oppInput(overrides), { actor: 'operator-1' });
  await ctx.opportunities.scoring.score(opp.id, reviewScore(), { actor: 'operator-1' });
  await ctx.opportunities.transition(opp.id, 'qualified', { actor: 'operator-1' });
  return ctx.opportunities.transition(opp.id, 'approved', { actor: 'reviewer-1' });
}

let emailCounter = 0;
function uniqueEmail(domain = 'example.org') {
  emailCounter += 1;
  return `editor-${emailCounter}@${domain}`;
}

async function makeContact(ctx, email = uniqueEmail()) {
  return ctx.outreach.createContact({
    email,
    display_name: 'Synthetic Editor',
    source_type: 'public_page',
    source_url: 'https://example.org/contact',
    provenance: { source: 'public_page', source_url: 'https://example.org/contact' },
  }, { actor: 'operator-1' });
}

async function makeCampaign(ctx, overrides = {}) {
  const name = overrides.name || `Campaign ${Math.random().toString(36).slice(2, 8)}`;
  return ctx.outreach.createCampaign({ name, ...overrides }, { actor: 'operator-1' });
}

async function makeTemplate(ctx, overrides = {}) {
  const name = overrides.name || `Template ${Math.random().toString(36).slice(2, 8)}`;
  return ctx.outreach.createTemplate({
    name,
    subject: 'اقتراح مرجع: {{page}}',
    body: 'مرحباً {{name}}،\n\nأعددنا {{asset}} موثقاً بالمصادر.\n\nشكراً لكم.',
    ...overrides,
  }, { actor: 'operator-1' });
}

async function draftMessage(ctx, { opp, campaign, template, contact, ...input } = {}) {
  const c = campaign || await makeCampaign(ctx);
  const o = opp || await approvedOpportunity(ctx);
  const contactRow = contact || await makeContact(ctx);
  const variables = input.variables || {
    page: 'صفحة الموارد', name: 'فريق التحرير', asset: 'تقرير إحصائي',
  };
  return ctx.outreach.draftMessage({
    ...input,
    campaignId: c.id,
    opportunityId: o.id,
    templateId: template?.id || null,
    contactId: contactRow.id,
    variables,
    subject: template ? undefined : (input.subject || 'Synthetic subject'),
    body: template ? undefined : (input.body || 'Synthetic body'),
  }, { actor: 'operator-1' });
}

async function approvedMessage(ctx, options = {}) {
  const campaign = options.campaign || await makeCampaign(ctx);
  const opp = options.opp || await approvedOpportunity(ctx);
  const contact = options.contact || await makeContact(ctx);
  const template = options.template !== undefined ? options.template : await makeTemplate(ctx);
  const message = await draftMessage(ctx, {
    opp, campaign, contact, template, variables: options.variables,
    subject: options.subject, body: options.body, article_id: options.article_id,
  });
  await ctx.outreach.submitForApproval(message.id, { actor: 'operator-1' });
  const approved = await ctx.outreach.approveMessage(message.id, { actor: 'reviewer-1' });
  return {
    campaign, opp, contact, template, message: approved.message, approval: approved,
  };
}

async function fakeEngine(extraConfig = {}) {
  const fake = createFakeSender({ provider: 'fake' });
  const ctx = await testEngine({
    config: {
      outreachSendingEnabled: true,
      outreachProvider: 'fake',
      outreachDomainCooldownHours: 0,
      ...extraConfig,
    },
    sender: fake,
  });
  return { ctx, fake };
}

async function sendAndDispatch(ctx, messageId, workerId = 'p09-dispatcher') {
  const queued = await ctx.outreach.sendMessage(messageId, { actor: 'operator-1' });
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce(workerId, { tenantId: ctx.tenant.id });
  return { queued, outcome, dispatcher };
}

function tokenFromBody(body) {
  const match = String(body).match(/\/api\/outreach\/unsubscribe\?token=([^\s]+)/);
  assert.ok(match, 'unsubscribe footer token is present');
  return decodeURIComponent(match[1]);
}

// ---------------------------------------------------------------------------
// 1. Encryption at rest, HMAC lookup, provenance and key rotation
// ---------------------------------------------------------------------------

test('P09 contacts: encrypted at rest, HMAC lookup, masked serialization, provenance required', async () => {
  const ctx = await testEngine();
  await assert.rejects(() => ctx.outreach.createContact({
    email: 'no-prov@example.org', source_type: 'public_page', provenance: {},
  }, { actor: 'operator-1' }), /provenance is required/);
  await assert.rejects(() => ctx.outreach.createContact({
    email: 'no-ref@example.org', source_type: 'public_page', provenance: { source: 'operator_only' },
  }, { actor: 'operator-1' }), /requires a source_url/);
  await assert.rejects(() => ctx.outreach.createContact({
    email: 'bad-type@example.org', source_type: 'invented_type',
    source_url: 'https://example.org/x', provenance: { source_url: 'https://example.org/x' },
  }, { actor: 'operator-1' }), /source_type/);
  await assert.rejects(() => ctx.outreach.createContact({
    email: 'not-an-email', source_type: 'public_page',
    source_url: 'https://example.org/x', provenance: { source_url: 'https://example.org/x' },
  }, { actor: 'operator-1' }), /valid address/);

  const created = await makeContact(ctx, 'Newsroom@Example.org');
  assert.equal(created.email, undefined, 'plaintext email is never serialized');
  assert.equal(created.email_ciphertext, undefined);
  assert.equal(created.email_mask ?? created.email_masked, 'n*******@example.org');
  assert.equal(created.email_domain, 'example.org');
  assert.match(created.email_hash, /^[a-f0-9]{64}$/);
  assert.ok(created.provenance.source_url);

  const raw = await ctx.store.get('outreach_contacts', created.id);
  assert.match(raw.email_ciphertext, /^v1\.[a-f0-9]{12}\./);
  assert.ok(!raw.email_ciphertext.includes('newsroom'), 'ciphertext must not contain plaintext');
  assert.equal(raw.email_ciphertext.toLowerCase().includes('newsroom'), false);
  assert.equal(ctx.outreach.contacts.decrypt(raw), 'newsroom@example.org');

  await assert.rejects(() => ctx.outreach.createContact({
    email: '  newsroom@example.org ', source_type: 'public_page',
    source_url: 'https://example.org/contact', provenance: { source_url: 'https://example.org/contact' },
  }, { actor: 'operator-1' }), /already exists/);
  const ensured = await ctx.outreach.ensureContact({
    email: 'newsroom@example.org', source_type: 'public_page',
    source_url: 'https://example.org/contact', provenance: { source_url: 'https://example.org/contact' },
  }, { actor: 'operator-1' });
  assert.equal(ensured.deduplicated, true);
  assert.equal(ensured.contact.id, created.id);

  await assert.rejects(() => ctx.outreach.updateContact(created.id, { email: 'changed@example.org' }, {
    actor: 'operator-1',
  }), /immutable/);
  const updated = await ctx.outreach.updateContact(created.id, { notes: 'operator note' }, {
    actor: 'operator-1',
  });
  assert.equal(updated.notes, 'operator note');
  assert.equal(updated.email_hash, created.email_hash);
});

test('P09 contacts: missing encryption/hash keys fail closed; key rotation decrypts previous ciphertext', async () => {
  const noEncryption = await testEngine({ config: { contactEncryptionKey: null } });
  await assert.rejects(() => noEncryption.outreach.createContact({
    email: 'x@example.org', source_type: 'public_page',
    source_url: 'https://example.org/x', provenance: { source_url: 'https://example.org/x' },
  }, { actor: 'operator-1' }), /encryption key is not configured/);

  const noHash = await testEngine({ config: { contactHashKey: null } });
  await assert.rejects(() => noHash.outreach.createContact({
    email: 'x@example.org', source_type: 'public_page',
    source_url: 'https://example.org/x', provenance: { source_url: 'https://example.org/x' },
  }, { actor: 'operator-1' }), /hash key is not configured/);

  const oldConfig = { contactEncryptionKey: 'aa'.repeat(32), contactHashKey: 'bb'.repeat(32) };
  const newConfig = {
    contactEncryptionKey: 'cc'.repeat(32),
    contactEncryptionPreviousKeys: [oldConfig.contactEncryptionKey],
    contactHashKey: 'bb'.repeat(32),
  };
  const ciphertext = encryptEmail('  Rotate@Example.org ', oldConfig);
  assert.equal(decryptEmail(ciphertext, newConfig), 'rotate@example.org');
  assert.throws(() => decryptEmail(ciphertext, {
    contactEncryptionKey: 'dd'.repeat(32), contactHashKey: 'bb'.repeat(32),
  }), /key rotation mismatch/);
  assert.equal(hashRecipient(' Rotate@Example.org ', oldConfig), hashRecipient('rotate@example.org', oldConfig));
  assert.match(hashRecipient('rotate@example.org', oldConfig), /^[a-f0-9]{64}$/);
});

// ---------------------------------------------------------------------------
// 2. Suppression / do-not-contact and signed unsubscribe
// ---------------------------------------------------------------------------

test('P09 suppressions: email/domain DNC registry is deduplicated and checked before any send', async () => {
  const ctx = await testEngine();
  const domain = await ctx.outreach.createSuppression({
    scope: 'domain', domain: 'example.org', reason: 'manual', source: 'operator',
  }, { actor: 'operator-1' });
  assert.equal(domain.suppression.scope, 'domain');
  const again = await ctx.outreach.createSuppression({
    scope: 'domain', domain: 'EXAMPLE.org', reason: 'manual', source: 'operator',
  }, { actor: 'operator-1' });
  assert.equal(again.deduplicated, true);
  assert.equal(again.suppression.id, domain.suppression.id);

  const byDomain = await ctx.outreach.checkSuppression({ email: 'anyone@example.org' });
  assert.equal(byDomain.suppressed, true);
  assert.equal(byDomain.matched[0].reason, 'manual');

  const emailHash = hashRecipient('optout@example.net', ctx.config);
  await ctx.outreach.createSuppression({
    email_hash: emailHash, email_domain: 'example.net', reason: 'unsubscribe', source: 'operator',
  }, { actor: 'operator-1' });
  const byEmail = await ctx.outreach.checkSuppression({ email: 'OPTOUT@example.net' });
  assert.equal(byEmail.suppressed, true);
  assert.ok(byEmail.matched.some((row) => row.reason === 'unsubscribe'));
  await assert.rejects(() => ctx.outreach.createSuppression({
    scope: 'email', email: 'x@example.org', reason: 'not-a-reason',
  }), /reason must be one of/);

  // Suppression list is append-only.
  await assert.rejects(() => ctx.store.update('outreach_suppressions', domain.suppression.id, {
    reason: 'manual',
  }), /append-only/);
});

test('P09 unsubscribe: signed token suppresses the recipient and blocks delivery; bad tokens rejected', async () => {
  const ctx = await testEngine();
  const { message, contact } = await approvedMessage(ctx);
  const token = tokenFromBody(message.body);
  const payload = verifySignedPayload(token, ctx.config.outreachUnsubscribeSecret);
  assert.equal(payload.typ, 'outreach_unsubscribe');
  assert.equal(payload.contact_id, contact.id);
  assert.equal(payload.message_id, message.id);
  assert.equal(payload.tenant_id, ctx.tenant.id);
  assert.equal(payload.email_hash, contact.email_hash);

  // Public route works without actor auth.
  const router = createRouter(ctx.platform);
  const response = await router.handle({
    method: 'GET', path: '/api/outreach/unsubscribe', query: { token },
  });
  assert.equal(response.status, 200);
  assert.equal(response.json.unsubscribed, true);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'suppressed');
  const rawContact = await ctx.store.get('outreach_contacts', contact.id);
  assert.equal(rawContact.status, 'unsubscribed');
  const check = await ctx.outreach.checkSuppression({ emailHash: contact.email_hash });
  assert.equal(check.suppressed, true);
  assert.ok(check.matched.some((row) => row.reason === 'unsubscribe'));

  // A tampered or foreign-tenant token is refused.
  await assert.rejects(() => ctx.outreach.processUnsubscribeToken(`${token}x`), /signature is invalid/);
  await assert.rejects(() => ctx.outreach.processUnsubscribeToken('not-a-token'), /malformed/);

  // A fresh message to the unsubscribed contact can never be drafted/approved.
  const campaign = await makeCampaign(ctx);
  const opp = await approvedOpportunity(ctx);
  const template = await makeTemplate(ctx);
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id, templateId: template.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /contact is unsubscribed/);
});

// ---------------------------------------------------------------------------
// 3. Governed templates
// ---------------------------------------------------------------------------

test('P09 templates: immutable versions, checksums, reviewer approval, version change invalidates approvals', async () => {
  const ctx = await testEngine();
  const template = await makeTemplate(ctx);
  assert.equal(template.current_version, 1);
  assert.equal(template.version.version, 1);
  assert.match(template.checksum, /^[a-f0-9]{64}$/);
  await assert.rejects(() => makeTemplate(ctx, { status: 'approved' }), /draft\/active\/pending_approval/);
  await assert.rejects(() => ctx.outreach.setTemplateStatus(template.id, 'approved', {
    actor: 'operator-1', role: 'operator',
  }), /only a reviewer/);
  await assert.rejects(() => ctx.outreach.setTemplateStatus(template.id, 'approved', {
    actor: 'operator-1',
  }), /only a reviewer/);
  const approvedTemplate = await ctx.outreach.setTemplateStatus(template.id, 'approved', {
    actor: 'reviewer-1', role: 'reviewer',
  });
  assert.equal(approvedTemplate.status, 'approved');
  assert.equal(approvedTemplate.approved_by, 'reviewer-1');
  assert.ok(approvedTemplate.approved_at);

  const { message, template: usedTemplate } = await approvedMessage(ctx, { template });
  const oldChecksum = (await ctx.outreach.listTemplateVersions(template.id))[0].checksum;
  await ctx.outreach.createTemplateVersion(template.id, {
    subject: 'اقتراح مرجع محدث: {{page}}',
    body: 'مرحباً {{name}}،\n\nنسخة جديدة من {{asset}}.\n\nشكراً.',
  }, { actor: 'operator-1' });
  const versions = await ctx.outreach.listTemplateVersions(template.id);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].checksum, oldChecksum);
  assert.equal(versions[0].subject, usedTemplate.subject, 'old version stays immutable');
  const updatedTemplate = await ctx.outreach.getTemplate(template.id);
  assert.equal(updatedTemplate.current_version, 2);

  const invalidated = await ctx.outreach.byId(message.id);
  assert.equal(invalidated.status, 'draft');
  const invalidations = await ctx.outreach.approvalInvalidations(message.id);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].reason_code, 'template_version_changed');
  const validity = await ctx.outreach.approvalValidity(invalidated, { actor: 'reviewer-1' });
  assert.equal(validity.valid, false);
  assert.ok(validity.reasons.includes('template_version_not_current'));
  await assert.rejects(() => ctx.outreach.submitForApproval(message.id, { actor: 'operator-1' }),
    /bindings are stale/);

  // Editing against the new current version re-binds and allows a fresh approval.
  const edited = await ctx.outreach.editMessage(message.id, {
    templateId: template.id,
    variables: { page: 'صفحة محدثة', name: 'فريق التحرير', asset: 'تقرير محدث' },
  }, { actor: 'operator-1' });
  assert.equal(edited.template_version, 2);
  assert.equal(edited.status, 'draft');
  await ctx.outreach.submitForApproval(edited.id, { actor: 'operator-1' });
  const reapproved = await ctx.outreach.approveMessage(edited.id, { actor: 'reviewer-1' });
  assert.equal(reapproved.status, 'approved');

  // Archived templates cannot be used for new drafts.
  const other = await makeTemplate(ctx);
  await ctx.outreach.setTemplateStatus(other.id, 'archived', { actor: 'operator-1' });
  const campaign = await makeCampaign(ctx);
  const opp = await approvedOpportunity(ctx);
  const contact = await makeContact(ctx);
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id, templateId: other.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /active or approved/);
  await assert.rejects(() => ctx.outreach.createTemplateVersion(other.id, { subject: 'x {{page}}' }, {
    actor: 'operator-1',
  }), /archived template/);
});

// ---------------------------------------------------------------------------
// 4. Scoring V2 gate and invalidation on scoring change
// ---------------------------------------------------------------------------

test('P09 scoring gate: eligibility requires approved fresh veto-free Scoring V2', async () => {
  const ctx = await testEngine();
  const campaign = await makeCampaign(ctx);
  const template = await makeTemplate(ctx);
  const contact = await makeContact(ctx);
  const rawOpp = await ctx.opportunities.create(oppInput(), { actor: 'operator-1' });
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: rawOpp.id, templateId: template.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /not eligible for outreach/);

  const vetoed = await ctx.opportunities.create(oppInput({ paid_link_offered: true }), { actor: 'operator-1' });
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: vetoed.id, templateId: template.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /not eligible for outreach/);

  const qualifiedOnly = await ctx.opportunities.create(oppInput(), { actor: 'operator-1' });
  await ctx.opportunities.scoring.score(qualifiedOnly.id, reviewScore(), { actor: 'operator-1' });
  await ctx.opportunities.transition(qualifiedOnly.id, 'qualified', { actor: 'operator-1' });
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: qualifiedOnly.id, templateId: template.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /not eligible for outreach/);

  // A legacy hint on the opportunity is never auto-used as recipient.
  const approved = await approvedOpportunity(ctx);
  await assert.rejects(() => ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: approved.id, templateId: template.id,
    variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /contact is required/);
});

test('P09 scoring change after approval invalidates the message approval and blocks queueing', async () => {
  const { ctx } = await fakeEngine();
  const { message, opp } = await approvedMessage(ctx);
  await ctx.opportunities.scoring.score(opp.id, reviewScore(65), { actor: 'operator-1' });
  await assert.rejects(() => ctx.outreach.sendMessage(message.id, { actor: 'operator-1' }),
    /approval is not valid/);
  const stored = await ctx.outreach.byId(message.id);
  assert.equal(stored.status, 'approval_invalidated');
  assert.equal(stored.approval_id, null);
  const invalidations = await ctx.outreach.approvalInvalidations(message.id);
  assert.equal(invalidations.length, 1);
  assert.match(invalidations[0].reason_code, /OPPORTUNITY_STATUS|SCORING|APPROVAL/);
});

// ---------------------------------------------------------------------------
// 5. Immutable approval snapshots and binding changes
// ---------------------------------------------------------------------------

test('P09 approvals: reviewer role required, submit first, no self-approval, secret fails closed', async () => {
  const ctx = await testEngine();
  const message = await draftMessage(ctx);
  await assert.rejects(() => ctx.outreach.approveMessage(message.id, { actor: 'reviewer-1' }),
    /submitted for approval/);
  await ctx.outreach.submitForApproval(message.id, { actor: 'operator-1' });
  await assert.rejects(() => ctx.outreach.approveMessage(message.id, { actor: 'ghost-reviewer' }),
    /active provisioned reviewer/);
  await assert.rejects(() => ctx.outreach.approveMessage(message.id, { actor: 'operator-1' }),
    /only a reviewer/);
  await assert.rejects(() => ctx.outreach.approveMessage(message.id, {
    actor: 'reviewer-1', role: 'operator',
  }), /only a reviewer/);

  await ctx.platform.createActor(ctx.tenant.id, { name: 'self-reviewer', role: 'reviewer' });
  const selfMessage = await draftMessage(ctx, {});
  await ctx.outreach.submitForApproval(selfMessage.id, { actor: 'operator-1' });
  // A reviewer drafting their own message cannot approve it (self-approval).
  const own = await ctx.outreach.draftMessage({
    campaignId: selfMessage.campaign_id,
    opportunityId: selfMessage.opportunity_id,
    contactId: selfMessage.contact_id,
    subject: 'Self approval subject',
    body: 'Self approval body',
  }, { actor: 'self-reviewer' });
  await ctx.outreach.submitForApproval(own.id, { actor: 'self-reviewer' });
  await assert.rejects(() => ctx.outreach.approveMessage(own.id, { actor: 'self-reviewer' }),
    /self-approval/);

  const noSecret = await testEngine({ config: { outreachUnsubscribeSecret: null } });
  const secretMessage = await draftMessage(noSecret);
  await noSecret.outreach.submitForApproval(secretMessage.id, { actor: 'operator-1' });
  await assert.rejects(() => noSecret.outreach.approveMessage(secretMessage.id, { actor: 'reviewer-1' }),
    /UNSUBSCRIBE_SECRET/);
});

test('P09 approvals: immutable snapshot, edit/recipient changes invalidate, append-only rows', async () => {
  const ctx = await testEngine();
  const { message, contact, approval, template } = await approvedMessage(ctx);
  const snapshot = approval;
  assert.equal(snapshot.decision, 'APPROVED');
  assert.equal(snapshot.message_version, 1);
  assert.equal(snapshot.contact_id, contact.id);
  assert.equal(snapshot.recipient_hash, contact.email_hash);
  assert.equal(snapshot.opportunity_id, message.opportunity_id);
  assert.equal(snapshot.scoring_run_id, message.scoring_run_id);
  assert.equal(snapshot.scoring_fingerprint, message.scoring_fingerprint);
  assert.equal(snapshot.scoring_model_version, 'opportunity-score/2.0.0');
  assert.equal(snapshot.template_id, template.id);
  assert.equal(snapshot.template_version_id, message.template_version_id);
  assert.equal(snapshot.template_checksum, message.template_checksum);
  assert.equal(snapshot.subject_hash, message.subject_hash);
  assert.equal(snapshot.body_hash, message.body_hash);
  assert.equal(snapshot.content_hash, message.content_hash);
  assert.equal(snapshot.reviewer, 'reviewer-1');
  assert.equal(snapshot.reviewer_role, 'reviewer');

  await assert.rejects(() => ctx.store.update('outreach_message_approvals', snapshot.id, {
    decision: 'REJECTED',
  }), /append-only/);
  await assert.rejects(() => ctx.store.delete('outreach_message_approvals', snapshot.id), /append-only/);

  const edited = await ctx.outreach.editMessage(message.id, { subject: 'Sujet modifié' }, {
    actor: 'operator-1',
  });
  assert.equal(edited.status, 'draft');
  assert.equal(edited.message_version, 2);
  assert.equal(edited.approval_id, null);
  const approvals = await ctx.outreach.approvals(message.id);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].id, snapshot.id);
  assert.equal(approvals[0].decision, 'APPROVED', 'approval history stays immutable');
  const invalidations = await ctx.outreach.approvalInvalidations(message.id);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].approval_id, snapshot.id);
  assert.equal(invalidations[0].message_version, 1);

  // Re-submit and re-approve the edited version; fresh approval row is created.
  await ctx.outreach.submitForApproval(edited.id, { actor: 'operator-1' });
  const second = await ctx.outreach.approveMessage(edited.id, { actor: 'reviewer-2' }).catch((e) => e);
  // reviewer-2 was not provisioned: reviewer identity must be an active actor.
  assert.match(String(second.message), /active provisioned reviewer/);
  const approved2 = await ctx.outreach.approveMessage(edited.id, { actor: 'reviewer-1' });
  assert.equal(approved2.status, 'approved');
  assert.equal(approved2.id === snapshot.id, false);
  assert.equal((await ctx.outreach.approvals(edited.id)).length, 2);

  // Recipient change re-signs the unsubscribe link and invalidates approval.
  const newContact = await makeContact(ctx);
  const changed = await ctx.outreach.changeRecipient(message.id, { contact_id: newContact.id }, {
    actor: 'operator-1',
  });
  // message was approved v2 → recipient change invalidates to draft.
  assert.equal(changed.status, 'draft');
  assert.equal(changed.contact_id, newContact.id);
  assert.equal(changed.recipient_hash, newContact.email_hash);
  const token = tokenFromBody(changed.body);
  const payload = verifySignedPayload(token, ctx.config.outreachUnsubscribeSecret);
  assert.equal(payload.contact_id, newContact.id);
  assert.equal(payload.email_hash, newContact.email_hash);
  assert.ok(!changed.body.includes('للإلغاء من هذه الرسائل: ***'), 'footer is regenerated, not duplicated');
  const footerCount = (changed.body.match(/للإلغاء من هذه الرسائل/g) || []).length;
  assert.equal(footerCount, 1, 'editing/recipient change never duplicates the unsubscribe footer');
});

test('P09 approvals: article snapshot change invalidates and blocks delivery', async () => {
  const ctx = await testEngine();
  const { topic } = await approvedStatistic(ctx);
  const { article } = await governedDraft(ctx, topic.id);
  const contact = await makeContact(ctx);
  const campaign = await makeCampaign(ctx);
  const opp = await approvedOpportunity(ctx);
  const drafted = await draftMessage(ctx, {
    opp, campaign, contact, template: null, article_id: article.id,
    subject: 'Synthetic article outreach', body: 'Synthetic body for article binding.',
  });
  await ctx.outreach.submitForApproval(drafted.id, { actor: 'operator-1' });
  const approved = await ctx.outreach.approveMessage(drafted.id, { actor: 'reviewer-1' });
  assert.equal(approved.message.article_id, article.id);
  assert.equal(approved.article_id, article.id);
  assert.equal(approved.article_version, article.article_version);
  assert.match(approved.article_snapshot_hash, /^[a-f0-9]{64}$/);

  await ctx.store.update('research_articles', article.id, {
    content_html: `${article.content_html}<p>synthetic changed content</p>`,
  });
  const validity = await ctx.outreach.approvalValidity(approved.message, { actor: 'reviewer-1' });
  assert.equal(validity.valid, false);
  assert.ok(validity.reasons.includes('article_content_changed'));
  assert.equal((await ctx.outreach.byId(drafted.id)).status, 'approval_invalidated');
  assert.equal((await ctx.outreach.approvalInvalidations(drafted.id))[0].approval_id, approved.id);
});

// ---------------------------------------------------------------------------
// 6. Provider contract, outbox delivery, retries and ambiguous outcomes
// ---------------------------------------------------------------------------

test('P09 sender: disabled by default, requires matching provider id and explicit flag', async () => {
  const plain = await testEngine();
  assert.equal(plain.outreachSenderStatus ? plain.outreachSenderStatus().enabled : plain.platform.outreachSenderStatus().enabled, false);
  assert.equal(plain.platform.outreachSenderStatus().reason, 'no approved sender adapter wired');
  const { sendMessage } = { sendMessage: async (id) => plain.outreach.sendMessage(id, { actor: 'operator-1' }) };
  const msg = await approvedMessage(plain);
  await assert.rejects(() => sendMessage(msg.message.id), /sending is disabled/);

  const fake = createFakeSender({ provider: 'fake' });
  const noProvider = await testEngine({
    config: { outreachSendingEnabled: true }, sender: fake,
  });
  assert.equal(noProvider.platform.outreachSenderStatus().enabled, false);
  assert.match(noProvider.platform.outreachSenderStatus().reason, /AUTOPILOT_OUTREACH_PROVIDER/);

  const mismatch = await testEngine({
    config: { outreachSendingEnabled: true, outreachProvider: 'other' }, sender: fake,
  });
  assert.equal(mismatch.platform.outreachSenderStatus().enabled, false);
  assert.match(mismatch.platform.outreachSenderStatus().reason, /does not match wired adapter/);

  const noIdentity = await testEngine({
    config: { outreachSendingEnabled: true, outreachProvider: 'fake' },
    sender: { send: async () => ({ ref: 'x' }) },
  });
  assert.equal(noIdentity.platform.outreachSenderStatus().enabled, false);
  assert.match(noIdentity.platform.outreachSenderStatus().reason, /declare a provider id/);
});

test('P09 delivery: approved message queues through outbox and FakeSender sends once', async () => {
  const { ctx, fake } = await fakeEngine();
  const { message, opp, contact } = await approvedMessage(ctx);
  const queued = await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.outbox_event.event_type, 'outreach.email.send');
  assert.equal(queued.outbox_event.idempotency_key, `outreach-send:${message.id}:v1:${queued.approval_id}`);
  assert.equal(queued.outbox_event.payload.recipient_hash, contact.email_hash);
  assert.equal(queued.outbox_event.payload.approval_id, queued.approval_id);
  await assert.rejects(() => ctx.outreach.sendMessage(message.id, { actor: 'operator-1' }),
    /already queued/);

  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce('p09-dispatcher', { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].message_id, message.id);
  assert.ok(!fake.sent[0].body.includes('editor-'), 'fake sender never receives a raw stored email field');
  const sent = await ctx.outreach.byId(message.id);
  assert.equal(sent.status, 'sent');
  assert.match(sent.provider_ref, /^fake-/);
  assert.equal(sent.attempt_count, 1);
  assert.equal(sent.delivery_status, 'accepted');
  const events = await ctx.outreach.deliveryEvents(message.id);
  assert.ok(events.some((e) => e.event_type === 'accepted' && e.signature_verified === false));
  assert.equal((await ctx.opportunities.byId(opp.id)).status, 'in_outreach');

  // Completed outbox event is never dispatched a second time.
  assert.equal(await dispatcher.runOnce('p09-dispatcher', { tenantId: ctx.tenant.id }), null);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.callCount, 1);

  // FakeSender honors provider-side idempotency keys.
  const direct = createFakeSender({ provider: 'fake' });
  const response = await direct.send({ subject: 's', body: 'b' }, { idempotency_key: 'key-1' });
  const replay = await direct.send({ subject: 's', body: 'b' }, { idempotency_key: 'key-1' });
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.provider_message_id, response.provider_message_id);
  assert.equal(direct.sent.length, 1);
  await assert.rejects(() => direct.send({ subject: 's', body: 'b' }, {}), /idempotency_key is required/);
});

test('P09 delivery: retryable provider failure stays queued and retries, never double-sends', async () => {
  const { ctx, fake } = await fakeEngine();
  const { message } = await approvedMessage(ctx);
  const queued = await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  fake.setFailOnce('rate_limited');
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const first = await dispatcher.runOnce('p09-retry', { tenantId: ctx.tenant.id });
  assert.equal(first.status, 'pending');
  assert.equal(fake.sent.length, 0);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'queued');
  const [event] = await ctx.outbox.list();
  assert.equal(event.id, queued.outbox_event.id);
  assert.equal(event.status, 'pending');
  assert.equal(event.attempts, 1);
  // Make the retry due immediately, then dispatch again: it sends exactly once.
  await ctx.store.update('outbox_events', event.id, { run_after: new Date(0).toISOString() });
  const second = await dispatcher.runOnce('p09-retry', { tenantId: ctx.tenant.id });
  assert.equal(second.status, 'completed');
  assert.equal(fake.sent.length, 1);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'sent');
});

test('P09 delivery: ambiguous provider failure becomes delivery_unknown and is never blindly resent', async () => {
  const { ctx, fake } = await fakeEngine();
  const { message } = await approvedMessage(ctx);
  await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  fake.setAmbiguousOnce();
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce('p09-ambiguous', { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(fake.sent.length, 0);
  const stored = await ctx.outreach.byId(message.id);
  assert.equal(stored.status, 'delivery_unknown');
  assert.equal(stored.failure_code, 'AMBIGUOUS_DELIVERY');
  assert.ok((await ctx.outreach.deliveryEvents(message.id))
    .some((e) => e.event_type === 'delivery_unknown'));
  await assert.rejects(() => ctx.outreach.sendMessage(message.id, { actor: 'operator-1' }),
    /human-approved message/);
  assert.equal(await dispatcher.runOnce('p09-ambiguous', { tenantId: ctx.tenant.id }), null);
});

test('P09 delivery: permanent recipient_invalid fails, suppresses and never resends', async () => {
  const fake = createFakeSender({ provider: 'fake', failWith: 'recipient_invalid' });
  const ctx = await testEngine({
    config: {
      outreachSendingEnabled: true, outreachProvider: 'fake', outreachDomainCooldownHours: 0,
    },
    sender: fake,
  });
  const { message, contact } = await approvedMessage(ctx);
  await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce('p09-perm', { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(fake.sent.length, 0);
  const stored = await ctx.outreach.byId(message.id);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.failure_code, 'RECIPIENT_INVALID');
  const suppression = await ctx.outreach.checkSuppression({ emailHash: contact.email_hash });
  assert.equal(suppression.suppressed, true);
  assert.ok(suppression.matched.some((row) => row.reason === 'invalid_recipient'));
  assert.equal((await ctx.store.get('outreach_contacts', contact.id)).status, 'invalid');
  assert.equal(await dispatcher.runOnce('p09-perm', { tenantId: ctx.tenant.id }), null);
});

test('P09 delivery: cancelled queued message is skipped by dispatcher', async () => {
  const { ctx, fake } = await fakeEngine();
  const { message } = await approvedMessage(ctx);
  await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  const cancelled = await ctx.outreach.cancelMessage(message.id, {
    actor: 'operator-1', reason: 'cancelled before dispatch',
  });
  assert.equal(cancelled.status, 'cancelled');
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce('p09-cancel', { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.result.skipped, true);
  assert.equal(fake.sent.length, 0);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'cancelled');
});

test('P09 delivery limits: tenant/campaign daily caps and domain cooldown are enforced at queue time', async () => {
  const { ctx, fake } = await fakeEngine({ outreachTenantDailyLimit: 1 });
  const first = await approvedMessage(ctx);
  await ctx.outreach.sendMessage(first.message.id, { actor: 'operator-1' });
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  await dispatcher.runOnce('p09-limit', { tenantId: ctx.tenant.id });
  assert.equal(fake.sent.length, 1);
  const second = await approvedMessage(ctx);
  await assert.rejects(() => ctx.outreach.sendMessage(second.message.id, { actor: 'operator-1' }),
    /tenant daily delivery limit/);

  const domainEngine = await fakeEngine({ outreachDomainCooldownHours: 24 });
  const d1 = await approvedMessage(domainEngine.ctx);
  await domainEngine.ctx.outreach.sendMessage(d1.message.id, { actor: 'operator-1' });
  const dDispatcher = createOutboxDispatcher({ platform: domainEngine.ctx.platform });
  await dDispatcher.runOnce('p09-cooldown', { tenantId: domainEngine.ctx.tenant.id });
  assert.equal(domainEngine.fake.sent.length, 1);
  // Both synthetic contacts share example.org: cooldown blocks the next send.
  const d2 = await approvedMessage(domainEngine.ctx);
  await assert.rejects(() => domainEngine.ctx.outreach.sendMessage(d2.message.id, { actor: 'operator-1' }),
    /recipient domain cooldown/);

  const campaignEngine = await fakeEngine({ outreachCampaignDailyLimit: 50 });
  const campaign = await makeCampaign(campaignEngine.ctx, { daily_limit: 1 });
  const c1 = await approvedMessage(campaignEngine.ctx, { campaign });
  const c2 = await approvedMessage(campaignEngine.ctx, { campaign });
  await campaignEngine.ctx.outreach.sendMessage(c1.message.id, { actor: 'operator-1' });
  await createOutboxDispatcher({ platform: campaignEngine.ctx.platform })
    .runOnce('p09-campaign-limit', { tenantId: campaignEngine.ctx.tenant.id });
  await assert.rejects(() => campaignEngine.ctx.outreach.sendMessage(c2.message.id, { actor: 'operator-1' }),
    /campaign daily delivery limit/);
});

test('P09 delivery limits: worker limit conflict is retryable (pending), not dead-lettered', async () => {
  const { ctx, fake } = await fakeEngine({ outreachCampaignDailyLimit: 50 });
  const campaign = await makeCampaign(ctx, { daily_limit: 1 });
  const m1 = await approvedMessage(ctx, { campaign });
  const m2 = await approvedMessage(ctx, { campaign });
  // Queue both while zero have been sent today; dispatch enforces the cap.
  await ctx.outreach.sendMessage(m1.message.id, { actor: 'operator-1' });
  await ctx.outreach.sendMessage(m2.message.id, { actor: 'operator-1' });
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const o1 = await dispatcher.runOnce('p09-worker-limit', { tenantId: ctx.tenant.id });
  const o2 = await dispatcher.runOnce('p09-worker-limit', { tenantId: ctx.tenant.id });
  assert.equal(o1.status, 'completed');
  assert.equal(o2.status, 'pending');
  assert.equal(fake.sent.length, 1);
  const events = await ctx.outbox.list();
  assert.equal(events.filter((e) => e.status === 'pending').length, 1);
  assert.equal(events.filter((e) => e.status === 'dead').length, 0);
  assert.equal(events.find((e) => e.status === 'pending').attempts, 1);
});

// ---------------------------------------------------------------------------
// 7. Signed provider webhooks
// ---------------------------------------------------------------------------

test('P09 webhooks: signed delivery/bounce events update message, suppression and timeline', async () => {
  const { ctx, fake } = await fakeEngine();
  const { message, contact } = await approvedMessage(ctx);
  const { outcome, dispatcher } = await sendAndDispatch(ctx, message.id, 'p09-webhook');
  assert.equal(outcome.status, 'completed');
  const ref = (await ctx.outreach.byId(message.id)).provider_ref;
  assert.ok(ref);
  assert.equal(fake.sent.length, 1);

  const payload = {
    tenant_id: ctx.tenant.id,
    provider: 'fake',
    event: 'delivered',
    event_id: 'evt-delivered-1',
    message_id: message.id,
    provider_message_id: ref,
    occurred_at: new Date().toISOString(),
  };
  const signature = signWebhookPayload(payload, ctx.config.outreachWebhookSecret);
  await assert.rejects(() => ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload, signature: '0'.repeat(64),
  }), /signature is invalid/);
  await assert.rejects(() => ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload: { ...payload, tenant_id: undefined }, signature,
  }), /tenant_id/);

  const delivered = await ctx.platform.handleOutreachWebhook({ provider: 'fake', payload, signature });
  assert.equal(delivered.deduplicated, false);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'delivered');
  const events = await ctx.outreach.deliveryEvents(message.id);
  const deliveryEvent = events.find((e) => e.event_type === 'delivered');
  assert.ok(deliveryEvent);
  assert.equal(deliveryEvent.signature_verified, true);
  const duplicate = await ctx.platform.handleOutreachWebhook({ provider: 'fake', payload, signature });
  assert.equal(duplicate.deduplicated, true);
  assert.equal((await ctx.outreach.deliveryEvents(message.id))
    .filter((e) => e.event_type === 'delivered').length, 1);

  const bouncePayload = {
    tenant_id: ctx.tenant.id,
    provider: 'fake',
    event: 'bounced',
    event_id: 'evt-bounce-1',
    message_id: message.id,
    provider_message_id: ref,
    bounce_type: 'hard',
    reason: 'mailbox unavailable (synthetic)',
    occurred_at: new Date().toISOString(),
  };
  const bounceSignature = signWebhookPayload(bouncePayload, ctx.config.outreachWebhookSecret);
  const bounced = await ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload: bouncePayload, signature: bounceSignature,
  });
  assert.equal(bounced.deduplicated, false);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'bounced');
  assert.equal((await ctx.store.get('outreach_contacts', contact.id)).status, 'bounced');
  const suppression = await ctx.outreach.checkSuppression({ emailHash: contact.email_hash });
  assert.equal(suppression.suppressed, true);
  assert.ok(suppression.matched.some((row) => row.reason === 'hard_bounce'));
  assert.equal((await dispatcher.runOnce('p09-webhook', { tenantId: ctx.tenant.id })), null);

  const timeline = await ctx.outreach.timeline({ messageId: message.id });
  assert.ok(timeline.some((e) => e.event_type === 'delivered'));
  assert.ok(timeline.some((e) => e.event_type === 'bounced'));
  const summary = await ctx.outreach.relationshipSummary({ messageId: message.id });
  assert.ok(summary.event_count >= 5);
  assert.equal(summary.unsubscribed, false);

  await assert.rejects(() => ctx.outreach.handleWebhook({
    provider: 'fake',
    payload: { ...bouncePayload, event: 'unknown_event', event_id: 'evt-unknown' },
    signature: signWebhookPayload({ ...bouncePayload, event: 'unknown_event', event_id: 'evt-unknown' },
      ctx.config.outreachWebhookSecret),
  }), /unsupported webhook event/);

  // Router public webhook route (signed, no actor auth) accepts a new event.
  const router = createRouter(ctx.platform);
  const publicPayload = {
    tenant_id: ctx.tenant.id,
    provider: 'fake',
    event: 'complaint',
    event_id: 'evt-complaint-1',
    message_id: message.id,
    provider_message_id: ref,
    occurred_at: new Date().toISOString(),
  };
  const response = await router.handle({
    method: 'POST',
    path: '/api/outreach/webhooks/fake',
    headers: { 'x-outreach-signature': signWebhookPayload(publicPayload, ctx.config.outreachWebhookSecret) },
    body: publicPayload,
  });
  assert.equal(response.status, 200);
  assert.equal(response.json.event_type, 'complaint');
  assert.equal((await ctx.outreach.byId(message.id)).status, 'complained');
  assert.equal((await ctx.outreach.checkSuppression({ emailHash: contact.email_hash })).suppressed, true);
});

// ---------------------------------------------------------------------------
// 8. Relationship history, replies and analytics
// ---------------------------------------------------------------------------

test('P09 relationships/analytics: timeline spans outreach, reply is idempotent, rates are null-safe', async () => {
  const { ctx } = await fakeEngine();
  const { message, contact, opp } = await approvedMessage(ctx);
  const { dispatcher } = await sendAndDispatch(ctx, message.id, 'p09-analytics');
  const replied = await ctx.outreach.markReplied(message.id, {
    actor: 'operator-1', metadata: { channel: 'email' },
  });
  assert.equal(replied.message.status, 'replied');
  assert.equal(replied.deduplicated, false);
  const again = await ctx.outreach.markReplied(message.id, { actor: 'operator-1' });
  assert.equal(again.deduplicated, true);
  assert.equal((await ctx.outreach.deliveryEvents(message.id))
    .filter((e) => e.event_type === 'replied').length, 1);

  const timeline = await ctx.outreach.timeline({ contactId: contact.id });
  const types = timeline.map((e) => e.event_type);
  for (const expected of ['drafted', 'submitted_for_approval', 'approved', 'queued', 'sent', 'replied']) {
    assert.ok(types.includes(expected), `timeline has ${expected}`);
  }
  const summary = await ctx.outreach.relationshipSummary({ opportunityId: opp.id });
  assert.equal(summary.replied, true);
  assert.equal(summary.unsubscribed, false);
  assert.equal(summary.events_by_type.replied, 1);

  const analytics = await ctx.outreach.analytics();
  assert.equal(analytics.contacts.total, 1);
  assert.equal(analytics.messages.sent, 1);
  assert.equal(analytics.messages.replied, 1);
  assert.equal(analytics.rates.reply_rate, 1);
  assert.equal(analytics.rates.bounce_rate, 0);
  assert.equal(analytics.relationships, undefined);
  assert.equal(analytics.approvals.invalidations, 0);
  assert.equal(analytics.outbox.by_status.completed, 1);

  const empty = await testEngine();
  const emptyAnalytics = await empty.outreach.analytics();
  assert.equal(emptyAnalytics.rates.reply_rate, null);
  assert.equal(emptyAnalytics.rates.delivery_unknown_rate, null);
  assert.equal(await dispatcher.runOnce('p09-analytics', { tenantId: ctx.tenant.id }), null);
});

test('P09 monitoring promotion: verified live backlink promotes opportunity and records relationship event', async () => {
  const body = '<html><body><a href="https://example.com/research/x/">مرجعنا</a></body></html>';
  const ctx = await testEngine({
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  const opp = await approvedOpportunity(ctx, { target_page_url: 'https://example.org/live-promo' });
  const link = await ctx.monitoring.register({
    source_url: 'https://example.org/resources/live',
    target_url: 'https://example.com/research/x/',
    opportunity_id: opp.id,
  }, { actor: 'operator-1' });
  const checked = await ctx.monitoring.check(link.id, { actor: 'operator-1' });
  assert.equal(checked.backlink.status, 'live');
  const promoted = await ctx.opportunities.byId(opp.id);
  assert.equal(promoted.status, 'won');
  const timeline = await ctx.outreach.timeline({ opportunityId: opp.id });
  const verified = timeline.find((e) => e.event_type === 'backlink_verified');
  assert.ok(verified);
  assert.equal(verified.backlink_id, link.id);
  assert.equal(verified.metadata.source_url, 'https://example.org/resources/live');
});

// ---------------------------------------------------------------------------
// 9. RBAC, API routes and tenant isolation
// ---------------------------------------------------------------------------

test('P09 API/RBAC: operator drafts/queues, reviewer approves; roles cannot cross; public unsubscribe works', async () => {
  const { ctx, fake } = await fakeEngine();
  const router = createRouter(ctx.platform);
  const op = ctx.auth.operator;
  const rev = ctx.auth.reviewer;

  const opp = await approvedOpportunity(ctx);
  const campaign = (await router.handle({
    method: 'POST', path: '/api/outreach/campaigns', headers: op, body: { name: 'API Campaign' },
  })).json;
  const template = (await router.handle({
    method: 'POST', path: '/api/outreach/templates', headers: op,
    body: { name: 'API Template', subject: 'API {{page}}', body: 'API {{name}} {{asset}}' },
  })).json;
  const contactResponse = await router.handle({
    method: 'POST', path: '/api/outreach/contacts', headers: op,
    body: {
      email: 'api-editor@example.org',
      source_type: 'public_page',
      source_url: 'https://example.org/api-contact',
      provenance: { source: 'public_page', source_url: 'https://example.org/api-contact' },
    },
  });
  assert.equal(contactResponse.status, 201);
  assert.equal(contactResponse.json.email_masked, 'a*********@example.org');
  assert.equal(contactResponse.json.email_ciphertext, undefined);

  const draftResponse = await router.handle({
    method: 'POST', path: '/api/outreach/messages', headers: op,
    body: {
      campaign_id: campaign.id, opportunity_id: opp.id, template_id: template.id,
      contact_id: contactResponse.json.id,
      variables: { page: 'API page', name: 'API Editor', asset: 'API report' },
    },
  });
  assert.equal(draftResponse.status, 201);
  const messageId = draftResponse.json.id;

  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/outreach/messages/${messageId}/approve`, headers: op, body: {},
  }), /not permitted/);
  const submitted = await router.handle({
    method: 'POST', path: `/api/outreach/messages/${messageId}/submit`, headers: op, body: {},
  });
  assert.equal(submitted.json.status, 'pending_approval');
  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/outreach/templates/${template.id}/status`, headers: op,
    body: { status: 'approved' },
  }), /not permitted/);
  const approvedTemplate = await router.handle({
    method: 'POST', path: `/api/outreach/templates/${template.id}/status`, headers: rev,
    body: { status: 'approved' },
  });
  assert.equal(approvedTemplate.json.status, 'approved');

  const approvedMsg = await router.handle({
    method: 'POST', path: `/api/outreach/messages/${messageId}/approve`, headers: rev, body: {},
  });
  assert.equal(approvedMsg.json.status, 'approved');
  assert.equal(approvedMsg.json.reviewer, 'reviewer-1');
  const validity = await router.handle({
    method: 'GET', path: `/api/outreach/messages/${messageId}/approval/current`, headers: rev,
  });
  assert.equal(validity.json.valid, true);

  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/outreach/messages/${messageId}/send`, headers: rev, body: {},
  }), /not permitted/);
  const queued = await router.handle({
    method: 'POST', path: `/api/outreach/messages/${messageId}/send`, headers: op, body: {},
  });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.status, 'queued');
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  assert.equal((await dispatcher.runOnce('p09-api', { tenantId: ctx.tenant.id })).status, 'completed');
  assert.equal(fake.sent.length, 1);

  const analytics = await router.handle({
    method: 'GET', path: '/api/outreach/analytics', headers: op,
  });
  assert.equal(analytics.json.messages.sent, 1);
  const readiness = await router.handle({
    method: 'GET', path: '/api/outreach/readiness', headers: op,
  });
  assert.equal(readiness.json.sending_enabled, true);
  const timeline = await router.handle({
    method: 'GET', path: '/api/outreach/relationships', headers: rev,
    query: { message_id: messageId },
  });
  assert.ok(timeline.json.some((e) => e.event_type === 'sent'));

  // Reviewer cannot create contacts (write separation).
  await assert.rejects(() => router.handle({
    method: 'POST', path: '/api/outreach/contacts', headers: rev,
    body: { email: 'reviewer-created@example.org', source_type: 'public_page',
      source_url: 'https://example.org/x', provenance: { source_url: 'https://example.org/x' } },
  }), /not permitted/);
});

test('P09 tenant isolation (service layer): contacts, approvals, tokens never cross tenants', async () => {
  const a = await testEngine({ slug: 'p09-tenant-a' });
  const b = await testEngine({ slug: 'p09-tenant-b' });
  const { message, contact } = await approvedMessage(a);
  await assert.rejects(() => b.outreach.getContact(contact.id), /not found/);
  assert.equal(await b.outreach.byId(message.id), null);
  assert.equal((await b.outreach.listMessages()).length, 0);
  await assert.rejects(() => b.outreach.listTemplateVersions(message.template_id), /not found/);
  await assert.rejects(() => b.outreach.processUnsubscribeToken(tokenFromBody(message.body)),
    /belongs to another tenant/);
  const bCampaign = await makeCampaign(b);
  const bTemplate = await makeTemplate(b);
  const bContact = await makeContact(b);
  const bOpp = await approvedOpportunity(b);
  await assert.rejects(() => b.outreach.draftMessage({
    campaignId: bCampaign.id, opportunityId: bOpp.id, templateId: bTemplate.id,
    contactId: contact.id, variables: { page: 'x', name: 'y', asset: 'z' },
  }, { actor: 'operator-1' }), /not found/);
});
