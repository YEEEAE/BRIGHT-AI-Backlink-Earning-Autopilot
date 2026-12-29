// Synthetic fixtures only (example domains). No real outreach, links or APIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine, fakeFetch } from './helpers.mjs';
import { scoreOpportunity, policyViolation } from '../src/modules/opportunities.mjs';
import { renderTemplate } from '../src/modules/outreach.mjs';
import { parseAnchors, classifyRel } from '../src/modules/monitoring.mjs';
import { createRouter } from '../src/api/routes.mjs';

const oppInput = {
  type: 'resource_page', target_page_url: 'https://example.org/resources/ai-governance',
  title: 'AI governance resources (test)', contact_email: 'editor@example.org',
  relevance: 90, authority_estimate: 70, editorial_fit: 80,
  suggested_anchor: 'إحصائيات حوكمة الذكاء الاصطناعي',
  suggested_target_url: 'https://example.com/research/shadow-ai-statistics/',
};

test('opportunity scoring is explainable and uses only supplied signals', () => {
  const { score, grade, factors } = scoreOpportunity(oppInput);
  assert.equal(grade, 'A');
  assert.ok(score >= 70);
  assert.equal(factors.length, 5);
  const bare = scoreOpportunity({ type: 'directory', target_page_url: 'https://example.org' });
  assert.equal(bare.score, 0);
  assert.match(bare.factors[1].note, /not supplied/);
});

test('policy: paid links, exchanges and PBNs are rejected, never scored up', () => {
  const ctx = testEngine();
  for (const bad of [
    { ...oppInput, paid_link_offered: true },
    { ...oppInput, target_page_url: 'https://example.net/x', network_type: 'pbn' },
    { ...oppInput, target_page_url: 'https://example.com/x', link_exchange_required: true },
  ]) {
    const row = ctx.opportunities.create(bad, { actor: 'op' });
    assert.equal(row.status, 'rejected');
    assert.match(row.rejection_reason, /refused by policy/);
  }
  assert.equal(policyViolation(oppInput), null);
});

test('opportunity lifecycle requires human approval before outreach state', () => {
  const ctx = testEngine();
  const opp = ctx.opportunities.create(oppInput, { actor: 'op' });
  assert.throws(() => ctx.opportunities.transition(opp.id, 'in_outreach', { actor: 'op' }),
    /illegal opportunity transition/);
  ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  const approved = ctx.opportunities.transition(opp.id, 'approved', { actor: 'human-1' });
  assert.equal(approved.approved_by, 'human-1');
  assert.ok(approved.approved_at);
});

test('outreach: drafting never sends; approval + adapter + flag all required', async () => {
  const ctx = testEngine(); // no sender, sending disabled
  const opp = ctx.opportunities.create(oppInput, { actor: 'op' });
  ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  ctx.opportunities.transition(opp.id, 'approved', { actor: 'human-1' });
  const campaign = ctx.outreach.createCampaign({ name: 'Test campaign' }, { actor: 'op' });
  const template = ctx.outreach.createTemplate({
    name: 'Resource suggestion (test)',
    subject: 'اقتراح إضافة مرجع إلى {{page}}',
    body: 'مرحباً {{name}}، أعددنا {{asset}} موثقاً بالمصادر.',
  }, { actor: 'op' });
  const msg = ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id, templateId: template.id,
    variables: { page: 'صفحة الموارد', name: 'فريق التحرير', asset: 'تقرير إحصائي' },
  }, { actor: 'op' });
  assert.equal(msg.status, 'draft');
  await assert.rejects(ctx.outreach.sendMessage(msg.id, { actor: 'op' }), /human-approved/);
  ctx.outreach.submitForApproval(msg.id, { actor: 'op' });
  ctx.outreach.approveMessage(msg.id, { actor: 'human-1' });
  await assert.rejects(ctx.outreach.sendMessage(msg.id, { actor: 'op' }), /sending is disabled/);
  assert.equal(ctx.outreach.byId(msg.id).status, 'approved'); // nothing sent
});

test('outreach: with fake sender + flag, approved message sends once', async () => {
  const sent = [];
  const ctx = testEngine({
    config: { outreachSendingEnabled: true },
    sender: { send: async (m) => { sent.push(m); return { ref: 'test-ref-1' }; } },
  });
  const opp = ctx.opportunities.create(oppInput, { actor: 'op' });
  ctx.opportunities.transition(opp.id, 'qualified', { actor: 'op' });
  ctx.opportunities.transition(opp.id, 'approved', { actor: 'human-1' });
  const campaign = ctx.outreach.createCampaign({ name: 'Test 2' }, { actor: 'op' });
  const msg = ctx.outreach.draftMessage({
    campaignId: campaign.id, opportunityId: opp.id,
    variables: { subject: 'Test subject', body: 'Test body' },
  }, { actor: 'op' });
  ctx.outreach.approveMessage(msg.id, { actor: 'human-1' });
  const result = await ctx.outreach.sendMessage(msg.id, { actor: 'op' });
  assert.equal(result.status, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(ctx.opportunities.byId(opp.id).status, 'in_outreach');
});

test('template rendering refuses missing variables', () => {
  assert.throws(() => renderTemplate('Hi {{name}}', {}), /variables missing: name/);
  assert.equal(renderTemplate('Hi {{name}}', { name: 'Sara' }), 'Hi Sara');
});

test('monitoring: live dofollow, then lost, with change detection', async () => {
  let body = '<html><body><a href="https://example.com/research/x/">مرجعنا</a></body></html>';
  const ctx = testEngine({
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  const link = ctx.monitoring.register({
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
  assert.equal(ctx.monitoring.history(link.id).length, 2);
  assert.equal(ctx.monitoring.summary().lost, 1);
});

test('monitoring: rel classification', () => {
  const anchors = parseAnchors(
    '<a href="https://example.com/a" rel="nofollow noopener">A</a>'
    + '<a href="/b" rel="sponsored">B</a>', 'https://example.org/page');
  assert.equal(classifyRel(anchors[0].rel), 'nofollow');
  assert.equal(classifyRel(anchors[1].rel), 'sponsored');
  assert.equal(anchors[1].href, 'https://example.org/b');
});

test('multi-tenancy: rows, ids and references never cross tenants', () => {
  const ctx = testEngine();
  const other = ctx.platform.createTenant({ name: 'Other', slug: 'other' });
  const otherCtx = ctx.platform.tenant(other.id);
  const opp = ctx.opportunities.create(oppInput, { actor: 'op' });
  assert.equal(otherCtx.opportunities.byId(opp.id), null);
  assert.equal(otherCtx.opportunities.list().length, 0);
  // Same slug/URL allowed in another tenant (tenant-scoped uniqueness).
  const opp2 = otherCtx.opportunities.create(oppInput, { actor: 'op' });
  assert.notEqual(opp2.id, opp.id);
  assert.throws(() => otherCtx.store.update('opportunities', opp.id, { status: 'won' }), /not found/i);
});

test('BRIGHT AI client: disabled without config, key never in errors', async () => {
  const ctx = testEngine();
  assert.equal(ctx.brightAi.isEnabled(), false);
  await assert.rejects(ctx.brightAi.health(), /not configured/);

  const calls = [];
  const configured = testEngine({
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

test('API: operator auth, tenant header, opportunity + outreach flow', async () => {
  const ctx = testEngine();
  const router = createRouter(ctx.platform);
  const tenantId = ctx.tenant.id;
  const auth = { authorization: 'Bearer test-operator-token', 'x-tenant-id': tenantId };
  await assert.rejects(router.handle({ method: 'GET', path: '/api/opportunities', headers: {} }),
    /authorization/);
  const created = await router.handle({
    method: 'POST', path: '/api/opportunities', headers: auth, body: oppInput,
  });
  assert.equal(created.status, 201);
  const list = await router.handle({ method: 'GET', path: '/api/opportunities', headers: auth });
  assert.equal(list.json.length, 1);
  const health = await router.handle({ method: 'GET', path: '/api/research/health', headers: auth });
  assert.equal(health.json.bright_ai_integration_enabled, false);
  assert.equal(health.json.outreach_sending_configured, false);
});

test('jobs: enqueue is idempotent and drain runs handlers', async () => {
  const ctx = testEngine({
    fetchImpl: fakeFetch({ '*': { body: '<a href="https://example.com/x/">x</a>' } }),
  });
  const link = ctx.monitoring.register({
    source_url: 'https://example.org/r', target_url: 'https://example.com/x/',
  }, { actor: 'op' });
  const a = ctx.jobs.enqueue('backlink_check', { backlink_id: link.id }, { idempotencyKey: 'check-1' });
  const b = ctx.jobs.enqueue('backlink_check', { backlink_id: link.id }, { idempotencyKey: 'check-1' });
  assert.equal(a.job.id, b.job.id);
  assert.equal(b.deduplicated, true);
  const results = await ctx.jobs.drain(ctx.jobHandlers);
  assert.equal(results.length, 1);
  assert.equal(ctx.monitoring.byId(link.id).status, 'live');
});
