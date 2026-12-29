import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, previewAnalyticsCsv } from '../src/discovery/phase06.mjs';
import { fakeFetch, testEngine } from './helpers.mjs';

const csv = [
  'date,clicks,impressions,query,page',
  '2026-12-01,3,40,"حوكمة, الذكاء الاصطناعي",https://example.com/governance',
].join('\n');

test('P06 CSV parser handles UTF-8 Arabic, quoted commas and escaped quotes', () => {
  const rows = parseCsv('query,notes\n"حوكمة, الذكاء", "قال ""مرجع"""\n');
  assert.equal(rows[0].row.query, 'حوكمة, الذكاء');
  assert.equal(rows[0].row.notes, 'قال "مرجع"');
});

test('P06 CSV preview separates provider metrics, rejects bad dates and detects duplicate rows', () => {
  const preview = previewAnalyticsCsv({
    provider: 'gsc', property_id: 'sc-domain:example.com', date_from: '2026-12-01', date_to: '2026-12-31',
    csv: `${csv}\n2026-12-01,3,40,"حوكمة, الذكاء الاصطناعي",https://example.com/governance\n2026-02-30,1,2,bad,https://example.com/`,
  });
  assert.equal(preview.row_count, 3);
  assert.equal(preview.accepted_rows, 1);
  assert.equal(preview.duplicate_rows, 1);
  assert.ok(preview.errors.some((row) => row.errors.includes('invalid_date')));
  assert.equal(preview.rows[0].metrics.clicks.unit, 'click');
  assert.equal(preview.rows[0].metrics.impressions.unit, 'impression');
});

test('P06 CSV preview rejects header-only files and provider-specific wrong schemas', () => {
  const base = { property_id:'property-1', date_from:'2026-12-01', date_to:'2026-12-31' };
  assert.throws(() => previewAnalyticsCsv({ ...base, provider:'gsc', csv:'date,clicks,impressions\n' }), /no data rows/);
  const wrongProvider = previewAnalyticsCsv({ ...base, provider:'gsc', csv:'date,sessions\n2026-12-01,3' });
  assert.ok(wrongProvider.errors[0].errors.includes('unsupported_column_sessions'));
});

test('P06 analytics batch is idempotently processed by the existing job system', async (t) => {
  const ctx = await testEngine(); t.after(() => ctx.platform.close());
  const batch = await ctx.analytics.stageImport({
    provider: 'gsc', property_id: 'sc-domain:example.com', date_from: '2026-12-01', date_to: '2026-12-31', csv,
  }, 'operator-1');
  const queued = await ctx.jobs.enqueue('analytics_import', { schema_version: 1, batch_id: batch.id, actor: 'operator-1' }, {
    idempotencyKey: `test-p06-${batch.id}`,
  });
  const result = await ctx.jobs.runOnce(ctx.jobHandlers, 'p06-worker');
  assert.equal(result.job.status, 'done');
  assert.equal((await ctx.store.select('analytics_metrics')).length, 2);
  assert.equal((await ctx.analytics.listMetrics({ provider: 'gsc' })).data.length, 2);
  assert.equal(queued.deduplicated, false);
  const again = await ctx.analytics.processImport(batch.id, 'operator-1');
  assert.equal(again.deduplicated, true);
  assert.equal((await ctx.store.select('analytics_metrics')).length, 2);
});

test('P06 analytics partial import requires explicit preview acceptance and preserves rejected row report', async (t) => {
  const ctx = await testEngine(); t.after(() => ctx.platform.close());
  const mixed = `${csv}\n2026-13-40,not-a-number,2,bad,https://example.com/`;
  await assert.rejects(() => ctx.analytics.stageImport({ provider:'gsc', property_id:'sc-domain:example.com', date_from:'2026-12-01', date_to:'2026-12-31', csv:mixed }, 'operator-1'), /accept_valid_rows=true/);
  const batch = await ctx.analytics.stageImport({ provider:'gsc', property_id:'sc-domain:example.com', date_from:'2026-12-01', date_to:'2026-12-31', csv:mixed, accept_valid_rows:true }, 'operator-1');
  assert.equal(batch.accepted_rows, 1);
  assert.equal(batch.rejected_rows, 1);
  assert.ok(batch.error_report[0].errors.includes('invalid_date'));
  await ctx.analytics.processImport(batch.id, 'operator-1');
  const finished = await ctx.store.get('analytics_import_batches', batch.id);
  assert.equal(finished.status, 'partial');
  assert.equal((await ctx.store.select('analytics_metrics')).length, 2);
});

test('P06 unapproved source cannot be ingested and reviewer approval is audited', async (t) => {
  const ctx = await testEngine({ fetchImpl: fakeFetch({ 'https://new.example.gov.sa/report': { body: '<html><p>Synthetic approved source.</p></html>' } }) }); t.after(() => ctx.platform.close());
  const { source, deduplicated } = await ctx.sources.register({
    domain: 'new.example.gov.sa', publisher_name: 'Synthetic agency', source_type: 'government',
  }, 'operator-1');
  assert.equal(deduplicated, false);
  assert.equal(source.approval_status, 'pending_review');
  const { topic } = await (async () => {
    const topic = await ctx.repos.topics.create({ title: 'Test', slug: 'test-p06', description: '', language: 'en' });
    return { topic };
  })();
  const registered = await ctx.discovery.registerSource({
    publisher: 'Synthetic agency', title: 'Synthetic report', source_type: 'government',
    source_url: 'https://new.example.gov.sa/report',
  }, 'operator-1').catch((error) => error);
  assert.equal(registered.code, 'FORBIDDEN');
  await ctx.sources.review(source.id, 'approved', 'reviewer-1');
  assert.equal((await ctx.sources.approved()).length, 1);
  const sourceRecord = await ctx.discovery.registerSource({
    publisher: 'Synthetic agency', title: 'Synthetic report', source_type: 'government',
    source_url: 'https://new.example.gov.sa/report',
  }, 'operator-1');
  const fetched = await ctx.discovery.ingestSource(sourceRecord.source.id, { topicId: topic.id, actor: 'operator-1' });
  assert.equal(fetched.source.verification_status, 'verified');
});

test('P06 providers remain disabled until explicitly enabled; query requires an adapter', async (t) => {
  const ctx = await testEngine(); t.after(() => ctx.platform.close());
  const rows = await ctx.providers.list();
  assert.equal(rows.find((row) => row.provider_id === 'manual').status, 'enabled');
  const provider = await ctx.providers.register({
    provider_id: 'synthetic-test', provider_name: 'Synthetic test provider', capabilities: ['resource_page'],
  }, 'operator-1');
  assert.equal(provider.status, 'disabled');
  await assert.rejects(() => ctx.providers.query('synthetic-test', {}, 'operator-1'), /disabled or unavailable/);
  await ctx.providers.setStatus('synthetic-test', 'enabled', 'operator-1');
  await assert.rejects(() => ctx.providers.query('synthetic-test', {}, 'operator-1'), /no approved provider adapter/);
});

test('P06 provider adapter timeout and invalid response fail closed', async (t) => {
  const ctx = await testEngine({ discoveryProviders: {
    slow: { search: () => new Promise((resolve) => setTimeout(() => resolve([]), 30)) },
    malformed: { search: async () => ({ results: [] }) },
  } }); t.after(() => ctx.platform.close());
  for (const provider_id of ['slow','malformed']) {
    const provider = await ctx.providers.register({
      provider_id, provider_name: `Synthetic ${provider_id}`, capabilities: ['resource_pages'], timeout_ms: 5,
    }, 'operator-1');
    await ctx.providers.setStatus(provider.provider_id, 'enabled', 'operator-1');
  }
  await assert.rejects(() => ctx.providers.query('slow', {}, 'operator-1'), /timed out/);
  await assert.rejects(() => ctx.providers.query('malformed', {}, 'operator-1'), /response must be an array/);
});

test('P06 candidates require evidence for approval and preserve human review', async (t) => {
  const ctx = await testEngine(); t.after(() => ctx.platform.close());
  const input = {
    candidate_type: 'resource_page', source_url: 'https://publisher.example/resources?utm_source=x#top',
    target_url: 'https://brightai.live/products/risk-engine/', brand_or_product: 'AI Risk Engine',
    title: 'Synthetic resource list',
  };
  const created = await ctx.candidates.create(input, 'operator-1');
  assert.equal(new URL(created.candidate.source_url).hash, '');
  assert.equal(created.candidate.status, 'discovered');
  await assert.rejects(() => ctx.candidates.review(created.candidate.id, 'approved', 'reviewer-1'), /requires attached evidence/);
  const evidenced = await ctx.candidates.create({ ...input, source_url: 'https://publisher.example/resources' }, 'operator-1', {
    source_url: 'https://publisher.example/resources', exact_excerpt: 'Synthetic fixture excerpt showing a relevant resource page.',
    evidence_class: 'OPERATOR_ESTIMATE', extracted_value: 'synthetic relevance note', verification_result: 'partial',
  });
  assert.equal(evidenced.deduplicated, false);
  const approved = await ctx.candidates.review(evidenced.candidate.id, 'approved', 'reviewer-1');
  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewer, 'reviewer-1');
});

test('P06 AEO distinguishes mentions, citations and unavailable observations', async (t) => {
  const ctx = await testEngine(); t.after(() => ctx.platform.close());
  const mentioned = await ctx.aeo.create({
    engine: 'Synthetic search engine', query: 'AI governance in Saudi Arabia', country: 'SA', language: 'ar',
    result_status: 'mentioned', brand_mentioned: true, measurement_method: 'manual synthetic fixture',
  }, 'operator-1');
  const cited = await ctx.aeo.create({
    engine: 'Synthetic search engine', query: 'AI risk controls', country: 'SA', language: 'en',
    result_status: 'cited_product_page', product_mentioned: 'AI Risk Engine',
    cited_url: 'https://brightai.live/products/risk-engine/', brand_mentioned: true,
    answer_excerpt: 'Synthetic fixture only.',
    evidence: { source_url: 'https://answers.example/query', exact_excerpt: 'Synthetic fixture citation excerpt.', evidence_class: 'OPERATOR_ESTIMATE', extracted_value: 'synthetic capture', verification_result: 'partial' },
  }, 'operator-1');
  const unavailable = await ctx.aeo.create({ engine: 'Engine X', query: 'test', result_status: 'unavailable' }, 'operator-1');
  assert.equal(mentioned.observation.citation_present, false);
  assert.equal(cited.observation.citation_present, true);
  assert.ok(cited.evidence.evidence_integrity.digest);
  assert.equal(unavailable.observation.result_status, 'unavailable');
  assert.equal((await ctx.aeo.list({ result_status: 'cited_product_page' })).pagination.total, 1);
});

test('P06 new resources remain tenant-scoped', async (t) => {
  const a = await testEngine({ slug: 'p06-tenant-a' }); const b = await testEngine({ slug: 'p06-tenant-b' });
  t.after(async () => { await a.platform.close(); await b.platform.close(); });
  const row = await a.candidates.create({ candidate_type: 'brand_mention', source_url: 'https://publisher.example/mention' }, 'operator-1');
  assert.equal(await b.store.get('discovery_candidates', row.candidate.id), null);
  assert.equal((await b.candidates.list()).pagination.total, 0);
});
