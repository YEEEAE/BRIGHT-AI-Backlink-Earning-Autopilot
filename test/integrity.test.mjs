import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { testEngine, seedTopicAndSource, approvedStatistic } from './helpers.mjs';
import { validateStatistic } from '../src/core/schema.mjs';

test('statistic without source fails validation and FK', () => {
  assert.throws(() => validateStatistic({ topic_id: 't', metric_value: 1 }), /source_id is required/);
  const engine = testEngine();
  const { topic } = seedTopicAndSource(engine);
  assert.throws(() => engine.repos.statistics.create({
    topic_id: topic.id, source_id: 'missing', metric_name: 'x', metric_value: 1,
    metric_unit: '%', source_excerpt: 'x', source_url: 'https://example.gov.sa/report',
  }), /references missing/);
});

test('unverified statistic cannot be approved or published in an article', async () => {
  const engine = testEngine();
  const { topic, source } = seedTopicAndSource(engine);
  const { candidates } = await engine.discovery.ingestSource(source.id, { topicId: topic.id, actor: 't' });
  assert.throws(() => engine.verification.approveStatistic(candidates[0].id, { actor: 'op' }),
    /illegal statistic transition/);
  assert.throws(() => engine.articles.generateArticle(topic.id, { actor: 'op' }),
    /no APPROVED_FOR_PUBLICATION/);
});

test('rejected statistic never appears in a generated article', async () => {
  const engine = testEngine();
  const { topic, source } = await approvedStatistic(engine);
  const bad = engine.repos.statistics.create({
    topic_id: topic.id, source_id: source.id, metric_name: 'رقم مرفوض للاختبار',
    metric_value: 97, metric_unit: '%', metric_definition: '', population: null,
    geography: null, sample_size: null, methodology: null, observation_start: null,
    observation_end: null, publication_date: null, source_excerpt: '97%',
    source_url: 'https://example.gov.sa/report',
  });
  engine.verification.rejectStatistic(bad.id, { actor: 'op', reason: 'غير موجود في المصدر' });
  const article = engine.articles.generateArticle(topic.id, { actor: 'op' });
  assert.doesNotMatch(article.content_html, /97 %/);
  assert.doesNotMatch(article.content_html, /رقم مرفوض/);
});

test('publish re-checks approval: stale cited statistic blocks publish', async () => {
  const engine = testEngine();
  const { topic, statistic } = await approvedStatistic(engine);
  const article = engine.articles.generateArticle(topic.id, { actor: 'op' });
  engine.verification.transition(
    engine.repos.statistics.byId(statistic.id), 'STALE', 'op', 'test');
  assert.throws(() => engine.articles.publishArticle(article.id, { actor: 'op' }),
    /not approved; publish refused/);
});

test('every published metric traces to evidence and a source', async () => {
  const engine = testEngine();
  const { topic } = await approvedStatistic(engine);
  const article = engine.articles.generateArticle(topic.id, { actor: 'op' });
  engine.articles.publishArticle(article.id, { actor: 'op' });
  for (const link of engine.repos.articles.statisticsOf(article.id)) {
    const s = engine.repos.statistics.byId(link.statistic_id);
    assert.ok(engine.repos.sources.byId(s.source_id));
    assert.ok(engine.repos.evidence.byStatistic(s.id).length >= 3);
    assert.ok(article.content_html.includes(s.source_url));
  }
});

test('verification log is append-only', async () => {
  const engine = testEngine();
  await approvedStatistic(engine);
  const log = engine.repos.logs.list()[0];
  assert.throws(() => engine.store.update('research_verification_logs', log.id, { result: 'x' }),
    /append-only/);
  assert.throws(() => engine.store.delete('research_verification_logs', log.id), /append-only/);
});

test('migrations encode the hard constraints', () => {
  const dir = new URL('../migrations/', import.meta.url);
  const sql = readdirSync(dir).sort()
    .map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  // Cross-tenant references are blocked by composite (id, tenant_id) FKs.
  assert.match(sql, /FOREIGN KEY \(source_id, tenant_id\) REFERENCES research_sources\(id, tenant_id\)/);
  assert.match(sql, /FOREIGN KEY \(topic_id, tenant_id\) REFERENCES research_topics\(id, tenant_id\)/);
  assert.match(sql, /FOREIGN KEY \(statistic_id, tenant_id\) REFERENCES research_statistics\(id, tenant_id\)/);
  assert.match(sql, /FOREIGN KEY \(article_id, tenant_id\) REFERENCES research_articles\(id, tenant_id\)/);
  assert.match(sql, /FOREIGN KEY \(opportunity_id, tenant_id\) REFERENCES opportunities\(id, tenant_id\)/);
  assert.match(sql, /FOREIGN KEY \(backlink_id, tenant_id\) REFERENCES backlinks\(id, tenant_id\)/);
  assert.match(sql, /APPROVED_FOR_PUBLICATION/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /NULLIF\(current_setting\(''app\.tenant_id'', true\), ''''\)::uuid/);
  assert.match(sql, /REVOKE UPDATE, DELETE ON research_verification_logs/);
  assert.match(sql, /UNIQUE \(tenant_id, idempotency_key\)/);
  assert.match(sql, /UNIQUE \(tenant_id, content_fingerprint\)/);
  assert.match(sql, /UNIQUE \(tenant_id, canonical_url\)/);
  assert.match(sql, /tenant_id uuid NOT NULL REFERENCES tenants/);
  assert.match(sql, /CHECK \(status IN \('queued','running','done','dead'\)\)/);
});
