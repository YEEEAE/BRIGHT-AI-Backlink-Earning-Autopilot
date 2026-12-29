import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FACTORS, VETO_CODES, normalizeFactor, scoreV2 } from '../src/modules/opportunity-scoring-v2.mjs';
import { testEngine } from './helpers.mjs';
import { createRouter } from '../src/api/routes.mjs';

const at = '2026-12-29T12:00:00.000Z';
function estimateFactors(keys = FACTORS.slice(0, 6).map((f) => f.key), value = 80) {
  return Object.fromEntries(keys.map((key) => [key, {
    evidence_class: 'OPERATOR_ESTIMATE', raw_value: value, normalized_value: value,
    captured_at: at, explanation: `Synthetic test estimate: ${value}/100`,
  }]));
}

test('V2 defines nine exact weights and clamps normalization boundaries including reverse scoring', () => {
  assert.equal(FACTORS.length, 9);
  assert.equal(FACTORS.reduce((sum, factor) => sum + factor.weight, 0), 100);
  assert.equal(normalizeFactor(-5), 0);
  assert.equal(normalizeFactor(150), 100);
  assert.equal(normalizeFactor(20, { min: 0, max: 100, reverse: true }), 80);
  assert.throws(() => normalizeFactor(1, { min: 2, max: 2 }), /min < max/);
});

test('missing is unknown; estimates contribute provisionally; model inference does not increase coverage', () => {
  const missing = scoreV2({});
  assert.equal(missing.score, null);
  assert.equal(missing.coverage, 0);
  assert.equal(missing.grade, 'INSUFFICIENT_DATA');
  const modelOnly = scoreV2({ factors: { topical_relevance: {
    evidence_class: 'MODEL_INFERENCE', normalized_value: 100, captured_at: at,
    explanation: 'suggestion only',
  } } });
  assert.equal(modelOnly.coverage, 0);
  const provisional = scoreV2({ factors: estimateFactors() }, { now: new Date(at) });
  assert.equal(provisional.coverage, 0.75);
  assert.equal(provisional.grade, 'B');
  assert.equal(provisional.requires_human_review, true);
  assert.equal(provisional.review_eligible, true);
  const evidencedZero = scoreV2({ factors: { topical_relevance: {
    evidence_class:'OPERATOR_ESTIMATE', raw_value:0, normalized_value:0, captured_at:at, explanation:'explicitly estimated zero',
  } } }, { now:new Date(at) });
  assert.equal(evidencedZero.factors[0].known, true);
  assert.equal(evidencedZero.factors[0].normalized_value, 0);
});

test('grade coverage thresholds and stale evidence are explicit', () => {
  const lessThan60 = scoreV2({ factors: estimateFactors(FACTORS.slice(0, 5).map((f) => f.key)) }, { now: new Date(at) });
  assert.equal(lessThan60.coverage, 0.65); // 20+15+10+10+10
  assert.equal(lessThan60.grade, 'C');
  const stale = scoreV2({ factors: { topical_relevance: {
    evidence_class: 'OPERATOR_ESTIMATE', normalized_value: 99,
    captured_at: '2020-01-01T00:00:00Z', explanation: 'old estimate',
  } } }, { now: new Date(at) });
  assert.equal(stale.coverage, 0);
  assert.equal(stale.factors[0].missing_reason, 'evidence is incomplete, invalid, or stale');
});

test('each hard veto overrides a high numeric score and requires attributed evidence or operator decision', () => {
  for (const code of VETO_CODES) {
    const veto = { code, explanation: 'Synthetic policy test decision', actor: 'reviewer-test', timestamp: at, operator_decision: true };
    const result = scoreV2({ factors: estimateFactors(FACTORS.map((f) => f.key), 100), vetoes: [veto] }, { now: new Date(at) });
    assert.equal(result.grade, 'A');
    assert.equal(result.state, 'VETOED');
    assert.equal(result.review_eligible, false);
  }
  assert.throws(() => scoreV2({ vetoes: [{ code: VETO_CODES[0], explanation: 'missing attribution' }] }), /requires explanation/);
});

test('scoring history is durable, idempotent, API RBAC protected, and approval requires a qualified v2 score', async () => {
  const ctx = await testEngine();
  const router = createRouter(ctx.platform);
  const created = await router.handle({ method: 'POST', path: '/api/opportunities', headers: ctx.auth.operator, body: {
    type: 'resource_page', target_page_url: 'https://example.org/resources/ai',
  } });
  const id = created.json.id;
  assert.equal(created.json.scoring.grade, 'INSUFFICIENT_DATA');
  await assert.rejects(() => router.handle({ method: 'POST', path: `/api/opportunities/${id}/score`, headers: ctx.auth.reviewer, body: {} }), /not permitted/);
  const input = { factors: estimateFactors(), vetoes: [] };
  const first = await router.handle({ method: 'POST', path: `/api/opportunities/${id}/score`, headers: ctx.auth.operator, body: input });
  const again = await router.handle({ method: 'POST', path: `/api/opportunities/${id}/score`, headers: ctx.auth.operator, body: input });
  assert.equal(first.json.id, again.json.id);
  assert.equal(first.json.factors.length, 9);
  assert.equal(first.json.coverage, 0.75);
  await assert.rejects(() => ctx.opportunities.scoring.score(id, { factors: { publisher_trustworthiness: {
    evidence_class:'PROVIDER_METRIC', raw_value:500, normalized_value:80, captured_at:at, provider:'Google Search Console',
    provider_class:'first_party', metric_definition:'visibility stats', evidence_reference:'gsc-export-1',
    provenance:{ dimensions:['page'], metric:'clicks' },
  } } }, { actor:'operator-1' }), /GSC clicks cannot be used/);
  await assert.rejects(() => ctx.opportunities.transition(id, 'approved', { actor: 'reviewer-1' }), /illegal opportunity transition/);
  await ctx.opportunities.transition(id, 'qualified', { actor: 'operator-1' });
  const approved = await ctx.opportunities.transition(id, 'approved', { actor: 'reviewer-1' });
  assert.equal(approved.status, 'approved');
  const changed = await ctx.opportunities.scoring.score(id, { factors: estimateFactors(undefined, 60) }, { actor: 'operator-1' });
  assert.equal(changed.id === first.json.id, false);
  const row = await ctx.opportunities.byId(id);
  assert.equal(row.status, 'qualified');
  assert.equal(row.approved_at, null);
  assert.equal(row.approval_invalidation_reason, 'scoring inputs or model changed; reviewer decision required');
  const history = await router.handle({ method: 'GET', path: `/api/opportunities/${id}/scores`, headers: ctx.auth.reviewer });
  assert.equal(history.json.pagination.total, 3);
});

test('all FACT_VERIFIED and PROVIDER_METRIC provenance requirements are enforced', () => {
  assert.throws(() => scoreV2({ factors: { invented_factor: { evidence_class:'OPERATOR_ESTIMATE', raw_value:70, normalized_value:70, captured_at:at, explanation:'test' } } }), /unknown scoring factor/);
  assert.equal(scoreV2({ factors: { topical_relevance: {
    evidence_class: 'FACT_VERIFIED', raw_value:70, normalized_value: 70, captured_at: at,
    source_url: 'https://example.org/evidence', evidence_reference: 'ev_test', verification_details: { method: 'manual' },
  } } }, { now: new Date(at) }).coverage, 0.2);
  const incomplete = scoreV2({ factors: { topical_relevance: {
    evidence_class: 'PROVIDER_METRIC', raw_value:70, normalized_value: 70, captured_at: at, provider: 'fixture',
  } } }, { now: new Date(at) });
  assert.equal(incomplete.coverage, 0);
  const validProvider = scoreV2({ factors: { real_audience: {
    evidence_class:'PROVIDER_METRIC', raw_value:70, normalized_value:70, captured_at:at,
    provider:'fixture', provider_class:'third_party', metric_definition:'monthly relevant visits estimate',
    evidence_reference:'provider-export-1', provenance:{ export_id:'fixture-1', country:'SA', period:'2026-12' },
  } } }, { now:new Date(at) });
  assert.equal(validProvider.coverage, 0.1);
});

test('candidate promotion is evidence-backed, deterministic, review-gated and duplicate-safe', async () => {
  const ctx = await testEngine();
  const router = createRouter(ctx.platform);
  const evidence = { source_url:'https://example.org/ai-resources', exact_excerpt:'Synthetic editorial source evidence', evidence_class:'OPERATOR_ESTIMATE', extracted_value:'synthetic source observation' };
  const result = await ctx.candidates.create({ candidate_type:'resource_page', source_url:'https://example.org/ai-resources', target_url:'https://example.com/research/ai-governance', publisher:'Synthetic Publisher', title:'AI governance references' }, 'operator-1', evidence);
  assert.equal(result.candidate.status, 'discovered');
  assert.deepEqual(await ctx.candidates.promote(result.candidate.id, 'operator-1'), { promoted:false, reason:'candidate_requires_reviewer_approval' });
  await ctx.candidates.review(result.candidate.id, 'approved', 'reviewer-1');
  const promoted = await ctx.candidates.promote(result.candidate.id, 'operator-1');
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.opportunity.type, 'resource_page');
  assert.equal(promoted.opportunity.target_page_url, result.candidate.source_url);
  assert.equal(promoted.opportunity.suggested_target_url, result.candidate.target_url);
  assert.equal((await ctx.candidates.promote(result.candidate.id, 'operator-1')).deduplicated, true);
  await assert.rejects(() => ctx.candidates.review(result.candidate.id, 'qualified', 'reviewer-1', 'recheck promoted candidate'), /promoted candidates cannot be reopened/);

  const apiCandidate = await ctx.candidates.create({ candidate_type:'resource_page', source_url:'https://example.org/api-resource', target_url:'https://example.com/research/governance', publisher:'API Publisher' }, 'operator-1', {
    source_url:'https://example.org/api-resource', exact_excerpt:'Synthetic API promotion evidence', evidence_class:'OPERATOR_ESTIMATE', extracted_value:'synthetic fixture',
  });
  await ctx.candidates.review(apiCandidate.candidate.id, 'approved', 'reviewer-1');
  const response = await router.handle({ method:'POST', path:`/api/candidates/${apiCandidate.candidate.id}/promote`, headers:ctx.auth.operator });
  assert.equal(response.json.promoted, true);
  assert.equal(response.json.scoring.grade, 'INSUFFICIENT_DATA');
  assert.ok(response.json.opportunity.latest_score_run_id);
});

test('candidate and analytics batch plus queued job roll back together; CSV size is bounded', async () => {
  const ctx = await testEngine({ config:{ analyticsCsvMaxBytes:100 } });
  const csv = 'date,clicks,impressions\n2026-12-01,1,2';
  assert.throws(() => ctx.analytics.preview({ provider:'gsc', property_id:'sc-domain:example.com', date_from:'2026-12-01', date_to:'2026-12-31', csv:`${csv}\n${'x'.repeat(150)}` }), (e) => e.status === 413);
  await assert.rejects(() => ctx.transaction(async (tx) => {
    const batch = await tx.analytics.stageImport({ provider:'gsc', property_id:'sc-domain:example.com', date_from:'2026-12-01', date_to:'2026-12-31', csv:'date,clicks,impressions\n2026-12-01,1,2' }, 'operator-1');
    await tx.jobs.enqueue('analytics_import', { schema_version:1, batch_id:batch.id }, { idempotencyKey:`analytics-import:${batch.id}`, actor:'operator-1' });
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal(await ctx.store.count('analytics_import_batches'), 0);
  await assert.rejects(() => ctx.transaction(async (tx) => {
    const candidate = await tx.candidates.create({ candidate_type:'resource_page', source_url:'https://example.org/resources' }, 'operator-1', {
      source_url:'https://example.org/resources', exact_excerpt:'Synthetic rollback evidence', evidence_class:'OPERATOR_ESTIMATE', extracted_value:'synthetic rollback fixture',
    });
    await tx.jobs.enqueue('candidate_normalize', { schema_version:1, candidate_id:candidate.candidate.id }, { idempotencyKey:`candidate-normalize:${candidate.candidate.id}`, actor:'operator-1' });
    throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.equal((await ctx.candidates.list()).pagination.total, 0);
  assert.equal(await ctx.store.count('research_jobs'), 0);
});
