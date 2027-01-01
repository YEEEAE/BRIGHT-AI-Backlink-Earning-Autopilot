// Synthetic fixtures only (example domains). No real outreach, links or APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine, fakeFetch } from './helpers.mjs';
import { policyViolation } from '../src/modules/opportunities.mjs';
import { renderTemplate } from '../src/modules/outreach.mjs';
import { parseAnchors, classifyRel } from '../src/modules/monitoring.mjs';
import { createRouter } from '../src/api/routes.mjs';
import { createOutboxDispatcher } from '../src/worker/outbox-dispatcher.mjs';
import { createFakeSender } from '../src/outreach/providers/fake.mjs';

const oppInput = {
  type: 'resource_page', target_page_url: 'https://example.org/resources/ai-governance',
  title: 'AI governance resources (test)', contact_email: 'editor@example.org',
  relevance: 90, authority_estimate: 70, editorial_fit: 80,
  suggested_anchor: 'إحصائيات حوكمة الذكاء الاصطناعي',
  suggested_target_url: 'https://example.com/research/shadow-ai-statistics/',
};
const reviewScore = (value = 80) => ({ factors: Object.fromEntries([
  'topical_relevance','publisher_trustworthiness','real_audience','editorial_quality','placement_context','target_page_relevance',
].map((key) => [key, { evidence_class:'OPERATOR_ESTIMATE', raw_value:value, normalized_value:value,
  captured_at:new Date().toISOString(), explanation:`synthetic review estimate ${value}` }])), vetoes:[] });
async function makeReviewEligible(ctx, opportunityId) {
  return ctx.opportunities.scoring.score(opportunityId, reviewScore(), { actor:'operator-1' });
}

test('new opportunities start as insufficient data, never with a legacy grade', async () => {
  const ctx = await testEngine();
  const row = await ctx.opportunities.create({ type:'directory', target_page_url:'https://example.org/resources' }, { actor:'operator-1' });
  assert.equal(row.score_state, 'INSUFFICIENT_DATA');
  assert.equal(row.grade, 'INSUFFICIENT_DATA');
  assert.equal((await ctx.opportunities.scoring.latest(row.id)).coverage, 0);
});

test('policy: paid links, exchanges and PBNs are rejected, never scored up', async () => {
  const ctx = await testEngine();
  for (const bad of [
    { ...oppInput, paid_link_offered: true },
    { ...oppInput, target_page_url: 'https://example.net/x', network_type: 'pbn' },
    { ...oppInput, target_page_url: 'https://example.com/x', link_exchange_required: true },
  ]) {
    const row = await ctx.opportunities.create(bad, { actor: 'op' });
    assert.equal(row.status, 'rejected');
    assert.match(row.rejection_reason, /refused by policy/);
    assert.equal((await ctx.opportunities.scoring.latest(row.id)).scoring_state, 'VETOED');
  }
  assert.equal(policyViolation(oppInput), null);
});

test('opportunity lifecycle requires human approval before outreach state', async () => {
  const ctx = await testEngine();
  const opp = await ctx.opportunities.create(oppInput, { actor: 'op' });
  await makeReviewEligible(ctx, opp.id);
  await assert.rejects(() => ctx.opportunities.transition(opp.id, 'in_outreach', { actor: 'op' }),
    /illegal opportunity transition/);
  await ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  const approved = await ctx.opportunities.transition(opp.id, 'approved', { actor: 'human-1' });
  assert.equal(approved.approved_by, 'human-1');
  assert.ok(approved.approved_at);
});

test('outreach: drafting never sends; approval + adapter + flag all required', async () => {
  const ctx = await testEngine(); // no sender, sending disabled
  const opp = await ctx.opportunities.create(oppInput, { actor: 'op' });
  await makeReviewEligible(ctx, opp.id);
  await ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  await ctx.opportunities.transition(opp.id, 'approved', { actor: 'reviewer-1' });
  const campaign = await ctx.outreach.createCampaign({ name: 'Test campaign' }, { actor: 'op' });
  const template = await ctx.outreach.createTemplate({
    name: 'Resource suggestion (test)',
    subject: 'اقتراح إضافة مرجع إلى {{page}}',
    body: 'مرحباً {{name}}، أعددنا {{asset}} موثقاً بالمصادر.',
  }, { actor: 'op' });
  const contact = await ctx.outreach.createContact({
    email: 'newsroom@example.org',
    source_type: 'public_page',
    source_url: 'https://example.org/contact',
    provenance: { source: 'public_page', source_url: 'https://example.org/contact' },
  }, { actor: 'operator-1' });
  const msg = await ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id, templateId: template.id,
    contactId: contact.id,
    variables: { page: 'صفحة الموارد', name: 'فريق التحرير', asset: 'تقرير إحصائي' },
  }, { actor: 'operator-1' });
  assert.equal(msg.status, 'draft');
  await assert.rejects(() => ctx.outreach.sendMessage(msg.id, { actor: 'op' }), /human-approved/);
  await ctx.outreach.submitForApproval(msg.id, { actor: 'operator-1' });
  await ctx.outreach.approveMessage(msg.id, { actor: 'reviewer-1' });
  await assert.rejects(() => ctx.outreach.sendMessage(msg.id, { actor: 'op' }), /sending is disabled/);
  assert.equal((await ctx.outreach.byId(msg.id)).status, 'approved'); // nothing sent
});

test('outreach: with fake sender + flag, approved message queues and sends once via outbox', async () => {
  const fake = createFakeSender({ provider: 'fake' });
  const ctx = await testEngine({
    config: { outreachSendingEnabled: true, outreachProvider: 'fake' },
    sender: fake,
  });
  const opp = await ctx.opportunities.create(oppInput, { actor: 'op' });
  await makeReviewEligible(ctx, opp.id);
  await ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  await ctx.opportunities.transition(opp.id, 'approved', { actor: 'reviewer-1' });
  const campaign = await ctx.outreach.createCampaign({ name: 'Test 2' }, { actor: 'op' });
  const contact = await ctx.outreach.createContact({
    email: 'editorial@example.org',
    source_type: 'public_page',
    source_url: 'https://example.org/team',
    provenance: { source: 'public_page', source_url: 'https://example.org/team' },
  }, { actor: 'operator-1' });
  const msg = await ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id, contactId: contact.id,
    variables: { subject: 'Test subject', body: 'Test body' },
  }, { actor: 'operator-1' });
  await ctx.outreach.submitForApproval(msg.id, { actor: 'operator-1' });
  await ctx.outreach.approveMessage(msg.id, { actor: 'reviewer-1' });
  const result = await ctx.outreach.sendMessage(msg.id, { actor: 'operator-1' });
  assert.equal(result.status, 'queued');
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce('test-dispatcher', { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(fake.sent.length, 1);
  assert.equal((await ctx.outreach.byId(msg.id)).status, 'sent');
  assert.equal((await ctx.opportunities.byId(opp.id)).status, 'in_outreach');
  // A completed outbox event is never dispatched (or sent) a second time.
  assert.equal(await dispatcher.runOnce('test-dispatcher', { tenantId: ctx.tenant.id }), null);
  assert.equal(fake.sent.length, 1);
});

test('template rendering refuses missing variables', () => {
  assert.throws(() => renderTemplate('Hi {{name}}', {}), /variables missing: name/);
  assert.equal(renderTemplate('Hi {{name}}', { name: 'Sara' }), 'Hi Sara');
});

test('monitoring: live dofollow, then lost, with change detection', async () => {
  let body = '<html><body><a href="https://example.com/research/x/">مرجعنا</a></body></html>';
  const ctx = await testEngine({
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  const link = await ctx.monitoring.register({
    source_url: 'https://example.org/resources', target_url: 'https://example.com/research/x/',
  }, { actor: 'op' });
  const first = await ctx.monitoring.check(link.id, { actor: 'op' });
  assert.equal(first.backlink.status, 'live');
  assert.equal(first.backlink.rel_type, 'dofollow');
  assert.equal(first.backlink.anchor_text, 'مرجعنا');
  body = '<html><body><p>link removed (test)</p></body></html>';
  const second = await ctx.monitoring.check(link.id, { actor: 'op' });
  assert.equal(second.backlink.status, 'lost');
  assert.ok(second.changes.some((c) => c.includes('live -> lost')));
  assert.equal((await ctx.monitoring.history(link.id)).length, 2);
  assert.equal((await ctx.monitoring.summary()).lost, 1);
});

test('monitoring: rel classification', () => {
  const anchors = parseAnchors(
    '<a href="https://example.com/a" rel="nofollow noopener">A</a>'
    + '<a href="/b" rel="sponsored">B</a>', 'https://example.org/page');
  assert.equal(classifyRel(anchors[0].rel), 'nofollow');
  assert.equal(classifyRel(anchors[1].rel), 'sponsored');
  assert.equal(anchors[1].href, 'https://example.org/b');
});

test('multi-tenancy: rows, ids and references never cross tenants', async () => {
  const ctx = await testEngine();
  const other = await ctx.platform.createTenant({ name: 'Other', slug: 'other' });
  const otherCtx = await ctx.platform.tenant(other.id);
  const opp = await ctx.opportunities.create(oppInput, { actor: 'op' });
  assert.equal(await otherCtx.opportunities.byId(opp.id), null);
  assert.equal((await otherCtx.opportunities.list()).length, 0);
  // Same slug/URL allowed in another tenant (tenant-scoped uniqueness).
  const opp2 = await otherCtx.opportunities.create(oppInput, { actor: 'op' });
  assert.notEqual(opp2.id, opp.id);
  await assert.rejects(() => otherCtx.store.update('opportunities', opp.id, { status: 'won' }),
    /not found/i);
});

test('BRIGHT AI client: disabled without config, key never in errors', async () => {
  const ctx = await testEngine();
  assert.equal(ctx.brightAi.isEnabled(), false);
  await assert.rejects(ctx.brightAi.health(), /not configured/);

  const calls = [];
  const configured = await testEngine({
    slug: 'brightai-tenant',
    config: { brightAiBaseUrl: 'https://brightai.example/api', brightAiApiKey: 'test-key-not-real' },
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers.authorization, idem: opts.headers['idempotency-key'] });
      return new Response(JSON.stringify({ status: 'ok' }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(configured.brightAi.isEnabled(), true);
  assert.deepEqual(await configured.brightAi.health(), { status: 'ok' });
  assert.equal(calls[0].auth, 'Bearer test-key-not-real');
  await configured.brightAi.publishResearchArticle({
    slug: 'x', title: 't', description: 'd', content_html: '<p>x</p>',
    canonical_url: 'https://example.com/research/x/', language: 'ar', seo: {},
  });
  assert.ok(calls[1].idem, 'POST carries idempotency key');
});

test('API: actor auth, tenant header, opportunity + outreach flow', async () => {
  const ctx = await testEngine();
  const router = createRouter(ctx.platform);
  await assert.rejects(router.handle({ method: 'GET', path: '/api/opportunities', headers: {} }),
    /authorization|API key/);
  // Platform admin token is not a tenant actor identity.
  await assert.rejects(router.handle({
    method: 'GET', path: '/api/opportunities', headers: ctx.auth.admin,
  }), /API key|unauthorized/);
  // A key for a different tenant cannot select another tenant via X-Tenant-Id.
  await assert.rejects(router.handle({
    method: 'GET', path: '/api/opportunities',
    headers: { ...ctx.auth.operator, 'x-tenant-id': '00000000-0000-0000-0000-000000000000' },
  }), /not authorized/);

  const created = await router.handle({
    method: 'POST', path: '/api/opportunities', headers: ctx.auth.operator, body: oppInput,
  });
  assert.equal(created.status, 201);
  await router.handle({ method:'POST', path:`/api/opportunities/${created.json.id}/score`, headers:ctx.auth.operator, body:reviewScore() });
  const list = await router.handle({
    method: 'GET', path: '/api/opportunities', headers: ctx.auth.operator,
  });
  assert.equal(list.json.length, 1);
  const qualified = await router.handle({
    method: 'POST', path: `/api/opportunities/${created.json.id}/transition`,
    headers: ctx.auth.operator, body: { to: 'qualified' },
  });
  assert.equal(qualified.json.status, 'qualified');
  // Operator cannot approve; reviewer can.
  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/opportunities/${created.json.id}/transition`,
    headers: ctx.auth.operator, body: { to: 'approved' },
  }), /not permitted/);
  const approved = await router.handle({
    method: 'POST', path: `/api/opportunities/${created.json.id}/transition`,
    headers: ctx.auth.reviewer, body: { to: 'approved' },
  });
  assert.equal(approved.json.status, 'approved');
  assert.equal(approved.json.approved_by, 'reviewer-1');

  const health = await router.handle({
    method: 'GET', path: '/api/research/health', headers: ctx.auth.operator,
  });
  assert.equal(health.json.bright_ai_integration_enabled, false);
  assert.equal(health.json.outreach_sending_configured, false);
});

test('jobs: enqueue is idempotent and drain runs handlers', async () => {
  const ctx = await testEngine({
    fetchImpl: fakeFetch({ '*': { body: '<a href="https://example.com/x/">x</a>' } }),
  });
  const link = await ctx.monitoring.register({
    source_url: 'https://example.org/r', target_url: 'https://example.com/x/',
  }, { actor: 'op' });
  const a = await ctx.jobs.enqueue('backlink_check', { backlink_id: link.id }, { idempotencyKey: 'check-1' });
  const b = await ctx.jobs.enqueue('backlink_check', { backlink_id: link.id }, { idempotencyKey: 'check-1' });
  assert.equal(a.job.id, b.job.id);
  assert.equal(b.deduplicated, true);
  const results = await ctx.jobs.drain(ctx.jobHandlers);
  assert.equal(results.length, 1);
  assert.equal((await ctx.monitoring.byId(link.id)).status, 'live');
});
