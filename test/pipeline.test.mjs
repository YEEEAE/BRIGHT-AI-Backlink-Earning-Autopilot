import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEngine, seedTopicAndSource, approvedStatistic, SOURCE_TEXT } from './helpers.mjs';
import { detectCandidates } from '../src/research/discovery.mjs';
import { assessReliability } from '../src/research/reliability.mjs';

test('discovery: registry allowlist required, dedup by canonical URL', async () => {
  const engine = await testEngine();
  await assert.rejects(engine.discovery.registerSource({
    publisher: 'x', title: 'y', source_type: 'government',
    source_url: 'https://not-registered.example/report',
  }, 'tester'), /not approved and enabled for discovery/);
  const { source } = await seedTopicAndSource(engine);
  const again = await engine.discovery.registerSource({
    publisher: 'جهة اختبار حكومية', title: 'تقرير اختبار', source_type: 'government',
    source_url: 'https://example.gov.sa/report?utm_source=x',
  }, 'tester');
  assert.equal(again.deduplicated, true);
  assert.equal(again.source.id, source.id);
});

test('ingest detects candidates deterministically without a model', async () => {
  const engine = await testEngine();
  const { topic, source } = await seedTopicAndSource(engine);
  const { candidates } = await engine.discovery.ingestSource(source.id, { topicId: topic.id, actor: 'tester' });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].metric_value, 42);
  assert.equal(candidates[0].verification_status, 'DISCOVERED');
  assert.equal(candidates[0].source_id, source.id);
});

test('candidate detection handles Arabic-Indic digits and percent sign', () => {
  const found = detectCandidates('أظهرت دراسة اختبار أن ٤٢٪ من المؤسسات تستخدم أدوات ذكاء اصطناعي دون إشراف.');
  assert.equal(found.length, 1);
  assert.equal(found[0].metric_value, 42);
});

test('full pipeline: ingest -> context -> verify -> approve -> article -> publish', async () => {
  const engine = await testEngine();
  const { topic, statistic } = await approvedStatistic(engine);
  assert.equal(statistic.verification_status, 'APPROVED_FOR_PUBLICATION');
  assert.equal(statistic.approved_by, 'operator-1');
  assert.ok((await engine.repos.evidence.byStatistic(statistic.id)).length >= 3);

  const article = await engine.articles.generateArticle(topic.id, { actor: 'operator-1' });
  assert.equal(article.publication_status, 'draft');
  assert.match(article.content_html, /42 %/);
  assert.match(article.content_html, /example\.gov\.sa\/report/); // citation to original source
  assert.match(article.content_html, /\/products\/test\//); // tenant-configured internal link
  assert.equal(article.canonical_url, 'https://example.com/research/shadow-ai-statistics/');
  assert.ok(article.seo.json_ld.some((x) => x['@type'] === 'Dataset'));
  assert.ok(article.seo.json_ld.some((x) => x['@type'] === 'BreadcrumbList'));

  const published = await engine.articles.publishArticle(article.id, { actor: 'operator-1' });
  assert.equal(published.publication_status, 'published');
  assert.ok(published.next_review_at > published.published_at);
});

test('verification rejects a value absent from the source, with reason', async () => {
  const engine = await testEngine();
  const { topic, source } = await seedTopicAndSource(engine);
  const stat = await engine.repos.statistics.create({
    topic_id: topic.id, source_id: source.id, metric_name: 'رقم مخترع للاختبار',
    metric_value: 97, metric_unit: '%', metric_definition: '', population: 'enterprises',
    geography: 'Saudi Arabia', sample_size: 100, methodology: 'survey',
    observation_start: null, observation_end: null, publication_date: '2026-01-15',
    source_excerpt: '97% invented', source_url: 'https://example.gov.sa/report',
  });
  const { statistic } = await engine.verification.verifyStatistic(stat.id, { actor: 'tester' });
  assert.equal(statistic.verification_status, 'REJECTED');
  assert.ok(statistic.rejection_reason);
});

test('partial context routes to human review, not verified', async () => {
  const engine = await testEngine();
  const { topic, source } = await seedTopicAndSource(engine);
  const { candidates } = await engine.discovery.ingestSource(source.id, { topicId: topic.id, actor: 'tester' });
  const { statistic } = await engine.verification.verifyStatistic(candidates[0].id, { actor: 'tester' });
  assert.equal(statistic.verification_status, 'NEEDS_HUMAN_REVIEW');
});

test('reliability explains factors, no numeric score', async () => {
  const engine = await testEngine();
  const { source } = await approvedStatistic(engine);
  const result = assessReliability(await engine.repos.sources.byId(source.id),
    { statistics: await engine.repos.statistics.bySource(source.id) });
  assert.ok(['high', 'medium', 'low'].includes(result.level));
  assert.ok(result.factors.length >= 5);
  assert.ok(result.factors.every((f) => f.reason && !('score' in f)));
});

test('article regeneration keeps canonical, bumps version, keeps revision', async () => {
  const engine = await testEngine();
  const { topic } = await approvedStatistic(engine);
  const first = await engine.articles.generateArticle(topic.id, { actor: 'op' });
  await engine.articles.publishArticle(first.id, { actor: 'op' });
  const second = await engine.articles.generateArticle(topic.id, { actor: 'op' });
  assert.equal(second.canonical_url, first.canonical_url);
  assert.equal(second.article_version, 2);
  assert.equal(second.publication_status, 'in_review'); // refresh never auto-publishes
  assert.equal((await engine.repos.articles.revisions(first.id)).length, 1);
});

test('monthly refresh flags stale when value disappears, preserves revision', async () => {
  let body = `<p>${SOURCE_TEXT}</p>`;
  const engine = await testEngine({
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  const { topic, source, statistic } = await approvedStatistic(engine);
  const article = await engine.articles.generateArticle(topic.id, { actor: 'op' });
  await engine.articles.publishArticle(article.id, { actor: 'op' });

  body = '<p>TEST FIXTURE updated page without the old figure.</p>';
  const result = await engine.refresh.revalidateSource(source.id, { actor: 'refresh' });
  assert.deepEqual(result.stale_statistics, [statistic.id]);
  assert.equal((await engine.repos.statistics.byId(statistic.id)).verification_status, 'STALE');
  assert.ok((await engine.repos.statistics.revisions(statistic.id)).length >= 1);
  assert.equal((await engine.repos.articles.byId(article.id)).publication_status, 'in_review');
  assert.equal((await engine.repos.articles.byId(article.id)).canonical_url, article.canonical_url);
});

test('refresh marks SOURCE_UNAVAILABLE instead of deleting', async () => {
  let ok = true;
  const engine = await testEngine({
    fetchImpl: async () => ok
      ? new Response(`<p>${SOURCE_TEXT}</p>`, { status: 200, headers: { 'content-type': 'text/html' } })
      : new Response('gone', { status: 404, headers: { 'content-type': 'text/html' } }),
  });
  const { source, statistic } = await approvedStatistic(engine);
  ok = false;
  const result = await engine.refresh.revalidateSource(source.id, { actor: 'refresh' });
  assert.equal(result.outcome, 'unavailable');
  assert.equal((await engine.repos.statistics.byId(statistic.id)).verification_status, 'SOURCE_UNAVAILABLE');
});
