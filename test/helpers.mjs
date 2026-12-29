// Shared test fixtures. ALL data here is synthetic test data, clearly
// labelled, on reserved example domains — never real statistics or links.
import { createPlatform } from '../src/platform.mjs';
import { loadConfig } from '../src/core/config.mjs';

export const SOURCE_TEXT = [
  'TEST FIXTURE. In a 2026 survey of 1,200 enterprises in Saudi Arabia,',
  '42% of participating enterprises reported shadow AI use by employees.',
  'Methodology: stratified survey of IT leaders, margin reported by publisher.',
].join(' ');

export function fakeFetch(routes) {
  return async (url) => {
    const route = routes[url] || routes['*'];
    if (!route) return new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } });
    if (route.redirect) {
      return new Response(null, { status: 302, headers: { location: route.redirect } });
    }
    return new Response(route.body ?? '', {
      status: route.status ?? 200,
      headers: { 'content-type': route.contentType ?? 'text/html; charset=utf-8' },
    });
  };
}

// Returns a tenant context (research + opportunities + outreach + monitoring)
// with .platform attached for tenant/API tests, plus human identities and API
// keys bound to that tenant (operator + reviewer).
export async function testEngine(overrides = {}) {
  const config = {
    ...loadConfig({}),
    operatorToken: 'test-operator-token',
    brandName: 'Test Brand',
    siteOrigin: 'https://example.com',
    internalLinks: [{ keywords: ['shadow ai'], label: 'Test Product', path: '/products/test/' }],
    ...(overrides.config || {}),
  };
  const platform = createPlatform({
    config,
    adapter: overrides.adapter,
    fetchImpl: overrides.fetchImpl || fakeFetch({
      'https://example.gov.sa/report': { body: `<html><body><p>${SOURCE_TEXT}</p></body></html>` },
    }),
    requestImpl: overrides.requestImpl,
    discoveryProviders: overrides.discoveryProviders,
    resolveHost: overrides.resolveHost || (async () => ['93.184.216.34']),
    provider: overrides.provider,
    sender: overrides.sender,
    allowTestFetchAdapter: true,
  });
  const slug = overrides.slug || 'test-tenant';
  const tenant = await platform.createTenant({ name: overrides.name || 'Test Tenant', slug });
  const operatorActor = await platform.createActor(tenant.id, { name: 'operator-1', role: 'operator' });
  const reviewerActor = await platform.createActor(tenant.id, { name: 'reviewer-1', role: 'reviewer' });
  const operatorKey = await platform.issueApiKey(tenant.id, operatorActor.id, { label: 'test-operator-key' });
  const reviewerKey = await platform.issueApiKey(tenant.id, reviewerActor.id, { label: 'test-reviewer-key' });
  const ctx = await platform.tenant(tenant.id);
  ctx.platform = platform;
  ctx.config = config;
  ctx.tenant = tenant;
  ctx.operatorActor = operatorActor;
  ctx.reviewerActor = reviewerActor;
  ctx.keys = { operator: operatorKey.key, reviewer: reviewerKey.key };
  ctx.auth = {
    operator: { authorization: `Bearer ${operatorKey.key}`, 'x-tenant-id': tenant.id },
    reviewer: { authorization: `Bearer ${reviewerKey.key}`, 'x-tenant-id': tenant.id },
    admin: { authorization: 'Bearer test-operator-token' },
  };
  return ctx;
}

export async function seedTopicAndSource(engine) {
  const topic = await engine.repos.topics.create({
    title: 'Shadow AI في السعودية (اختبار)', slug: 'shadow-ai',
    description: 'test topic', language: 'ar', geography: 'Saudi Arabia', industry: null,
  });
  const { entry } = await engine.discovery.registerDomain(
    { domain: 'example.gov.sa', publisher: 'جهة اختبار حكومية', source_type: 'government' }, 'tester');
  await engine.repos.registry.update(entry.id, {
    enabled: true, approval_status: 'approved', approved_by: 'synthetic-reviewer',
    approved_at: new Date().toISOString(),
  });
  const { source } = await engine.discovery.registerSource({
    publisher: 'جهة اختبار حكومية', title: 'تقرير اختبار', source_type: 'government',
    source_url: 'https://example.gov.sa/report', publication_date: '2026-01-15',
  }, 'tester');
  return { topic, source };
}

export async function approvedStatistic(engine) {
  const { topic, source } = await seedTopicAndSource(engine);
  const { candidates } = await engine.discovery.ingestSource(source.id, { topicId: topic.id, actor: 'tester' });
  const stat = candidates[0];
  await engine.verification.updateContext(stat.id, {
    population: 'enterprises participating in the survey',
    geography: 'Saudi Arabia',
    sample_size: 1200,
    methodology: 'stratified survey of IT leaders',
    metric_name: 'نسبة المؤسسات التي أبلغت عن استخدام Shadow AI (بيانات اختبار)',
  }, { actor: 'tester' });
  const { statistic } = await engine.verification.verifyStatistic(stat.id, { actor: 'tester' });
  const approved = await engine.verification.approveStatistic(statistic.id, { actor: 'operator-1' });
  return { topic, source, statistic: approved };
}
