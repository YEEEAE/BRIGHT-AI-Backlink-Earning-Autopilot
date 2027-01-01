// P08 — Content Intelligence & Editorial Governance unit/contract tests.
// Synthetic fixtures only (reserved example domains, test data labels).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  testEngine, seedTopicAndSource, approvedStatistic, briefInput, approvedBrief,
  governedDraft, approveGovernedArticle, governedArticle,
} from './helpers.mjs';
import { productLinksFor } from '../src/research/articles.mjs';
import { buildSeo, serializeJsonLd, sitemapEntries } from '../src/research/seo.mjs';
import { computeArticleHashes } from '../src/content/constants.mjs';
import { createRouter } from '../src/api/routes.mjs';

function evidenceRecord(evidenceId, overrides = {}) {
  return {
    evidence_id: evidenceId,
    source_url: 'https://example.gov.sa/report',
    canonical_url: 'https://example.gov.sa/report',
    captured_at: '2026-12-29T10:00:00.000Z',
    content_fingerprint: 'a'.repeat(64),
    evidence_type: 'HTML_EXCERPT',
    exact_excerpt: '42% of participating enterprises reported shadow AI use by employees',
    evidence_class: 'FACT_VERIFIED',
    extracted_value: '42',
    verified_value: '42',
    verification_method: 'deterministic-verifier',
    verification_version: 'deterministic-verifier/1.0.0',
    verification_result: 'pass',
    actor: 'operator-1',
    related_type: 'statistic',
    related_id: 'stat-p08-fixture',
    ...overrides,
  };
}

test('P08 brief: unknown metrics stay unknown; bare metrics, unapproved links and off-origin canonicals rejected', async () => {
  const engine = await testEngine();
  const { topic } = await seedTopicAndSource(engine);
  const brief = await engine.briefs.create(briefInput(topic.id), { actor: 'operator-1' });
  assert.equal(brief.status, 'draft');
  assert.deepEqual(brief.unknown_metrics, ['search_volume', 'keyword_difficulty', 'audience_size']);

  await assert.rejects(engine.briefs.create(briefInput(topic.id, {
    metric_evidence: { search_volume: 1200 },
  }), { actor: 'operator-1' }), /metric_evidence\.search_volume/);
  await assert.rejects(engine.briefs.create(briefInput(topic.id, {
    metric_evidence: { search_volume: { value: 1200 } },
  }), { actor: 'operator-1' }), /source_url/);

  await assert.rejects(engine.briefs.create(briefInput(topic.id, {
    internal_link_candidates: ['/not-approved-path/'],
  }), { actor: 'operator-1' }), /approved configured internal link/);

  await assert.rejects(engine.briefs.create(briefInput(topic.id, {
    proposed_canonical: 'https://other.example/research/shadow-ai-statistics/',
  }), { actor: 'operator-1' }), /site origin/);
  await assert.rejects(engine.briefs.create(briefInput(topic.id, {
    proposed_canonical: 'https://example.com/blog/shadow-ai-statistics/',
  }), { actor: 'operator-1' }), /approved \/research\/<slug>\/ destination/);

  const withMetric = await engine.briefs.create(briefInput(topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-metric/',
    metric_evidence: {
      search_volume: {
        value: 1200, source_url: 'https://example.gov.sa/report', captured_at: '2026-12-29T10:00:00.000Z',
        provider: 'synthetic-provider',
      },
    },
  }), { actor: 'operator-1' });
  assert.deepEqual(withMetric.unknown_metrics, ['keyword_difficulty', 'audience_size']);
  assert.equal(withMetric.metric_evidence.search_volume.source_url, 'https://example.gov.sa/report');
});

test('P08 brief lifecycle: illegal transitions, reviewer-only approval, rejection reason', async () => {
  const engine = await testEngine();
  const { topic } = await seedTopicAndSource(engine);
  const brief = await engine.briefs.create(briefInput(topic.id), { actor: 'operator-1' });

  await assert.rejects(engine.briefs.transition(brief.id, { decision: 'approved', actor: 'reviewer-1' }),
    /illegal brief transition draft -> approved/);
  await assert.rejects(engine.briefs.transition(brief.id, { decision: 'submit_review', actor: 'reviewer-1' }),
    /not permitted/);
  const submitted = await engine.briefs.transition(brief.id, { decision: 'submit_review', actor: 'operator-1' });
  assert.equal(submitted.status, 'in_review');
  await assert.rejects(engine.briefs.transition(brief.id, { decision: 'approved', actor: 'operator-1' }),
    /not permitted/);
  await assert.rejects(engine.briefs.transition(brief.id, { decision: 'rejected', actor: 'reviewer-1', reason: 'no' }),
    /at least 4 characters/);
  const approved = await engine.briefs.transition(brief.id, {
    decision: 'approved', actor: 'reviewer-1', reason: 'synthetic approval',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewed_by, 'reviewer-1');
  assert.ok(approved.reviewed_at);
  await assert.rejects(engine.briefs.transition(brief.id, { decision: 'rejected', actor: 'reviewer-1', reason: 'too late' }),
    /illegal brief transition/);
});

test('P08 generation: approved brief only; claim map emitted; missing required evidence stays explicit', async () => {
  const engine = await testEngine();
  const { topic } = await approvedStatistic(engine);
  const draftBrief = await engine.briefs.create(briefInput(topic.id), { actor: 'operator-1' });
  await assert.rejects(engine.generation.generateFromBrief(draftBrief.id, { actor: 'operator-1' }),
    /only an approved brief/);

  const brief = await approvedBrief(engine, topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-gaps/',
    required_claims: [{ text: 'ادعاء نوعي يتطلب دليلاً مستقلاً' }],
  });
  const result = await engine.generation.generateFromBrief(brief.id, { actor: 'operator-1' });
  assert.equal(result.article.brief_id, brief.id);
  assert.equal(result.article.publication_status, 'draft');
  assert.equal(result.claims.length, 2);
  const quantitative = result.claims.find((c) => c.claim_type === 'quantitative');
  assert.equal(quantitative.claim_key.startsWith('stat:'), true);
  assert.equal(quantitative.citation_no, 1);
  assert.equal(quantitative.verification_status, 'SUPPORTED');
  const qualitative = result.claims.find((c) => c.claim_type === 'qualitative');
  assert.equal(qualitative.verification_status, 'EVIDENCE_REQUIRED');
  assert.equal(qualitative.evidence_class, 'MISSING');
  assert.equal(result.evidence_gaps.length, 1);
  assert.equal(result.evidence_gaps[0].claim_key, qualitative.claim_key);
  assert.match(result.article.content_html, /ملاحظات الأدلة/);
  assert.match(result.article.content_html, /ادعاء نوعي يتطلب دليلاً مستقلاً/);
});

test('P08 claims: reviewer RBAC, evidence rules, provider metric provenance and estimate labeling', async () => {
  const engine = await testEngine();
  const { topic, statistic } = await approvedStatistic(engine);
  const fact = await engine.repos.evidenceRecords.save(evidenceRecord('ev_p08_fact'));
  const model = await engine.repos.evidenceRecords.save(evidenceRecord('ev_p08_model', {
    evidence_type: 'MODEL_EXTRACTION', evidence_class: 'MODEL_INFERENCE',
    extracted_value: '42', verified_value: null, verification_result: 'not_verified',
    exact_excerpt: 'model inferred shadow AI use',
  }));
  const provider = await engine.repos.evidenceRecords.save(evidenceRecord('ev_p08_provider', {
    evidence_type: 'PROVIDER_REPORT', evidence_class: 'PROVIDER_METRIC',
    extracted_value: '12', verified_value: null, verification_result: 'partial',
    exact_excerpt: 'Referring domains: 12',
  }));
  const estimate = await engine.repos.evidenceRecords.save(evidenceRecord('ev_p08_estimate', {
    evidence_type: 'OPERATOR_NOTE', evidence_class: 'OPERATOR_ESTIMATE',
    extracted_value: 'medium', verified_value: null, verification_result: 'partial',
    exact_excerpt: 'operator estimate synthesized for the test',
  }));

  const brief = await approvedBrief(engine, topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-claims/',
    required_claims: [
      { text: 'ادعاء بحاجة لدليل نوعي', evidence_id: fact.evidence_id },
      { text: 'ادعاء مبني على استدلال نموذج', evidence_id: model.evidence_id },
      { text: 'مقياس مزود بلا سياق كامل', evidence_id: provider.evidence_id },
      { text: 'تقدير مشغل معلن', evidence_id: estimate.evidence_id },
    ],
  });
  const { article, claims } = await engine.generation.generateFromBrief(brief.id, { actor: 'operator-1' });
  const byText = (snippet) => claims.find((c) => c.claim_text.includes(snippet));

  // Operator cannot approve a claim (service-layer RBAC).
  const quantitative = claims.find((c) => c.claim_type === 'quantitative');
  await assert.rejects(engine.claims.review(article.id, quantitative.id, {
    decision: 'approve', actor: 'operator-1', note: 'operator attempt',
  }), /not permitted/);

  const approvedQuant = await engine.claims.review(article.id, quantitative.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'statistic is approved for publication',
  });
  assert.equal(approvedQuant.verification_status, 'APPROVED');
  assert.equal(approvedQuant.reviewer, 'reviewer-1');
  assert.equal(approvedQuant.statistic_id, statistic.id);

  const factClaim = byText('دليل نوعي');
  assert.equal(factClaim.evidence_class, 'FACT_VERIFIED');
  assert.equal(factClaim.verification_status, 'NEEDS_REVIEW');
  const approvedFact = await engine.claims.review(article.id, factClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'verified fact evidence',
  });
  assert.equal(approvedFact.verification_status, 'APPROVED');

  const modelClaim = byText('استدلال نموذج');
  assert.equal(modelClaim.evidence_class, 'MODEL_INFERENCE');
  await assert.rejects(engine.claims.review(article.id, modelClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'cannot approve inference',
  }), /cannot be approved/);

  const providerClaim = byText('مقياس مزود');
  // Incomplete provider provenance cannot approve; complete provenance can.
  await assert.rejects(engine.claims.review(article.id, providerClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'missing provenance',
  }), /provider metric|provenance|required/);
  const approvedProvider = await engine.claims.review(article.id, providerClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'provider metric approved',
    evidence_id: provider.evidence_id,
    provider_metric: {
      provider: 'synthetic-provider', metric_definition: 'referring domains count',
      extracted_at: '2026-12-29T10:00:00.000Z', source_property: 'synthetic-property',
    },
  });
  assert.equal(approvedProvider.verification_status, 'APPROVED');
  assert.equal(approvedProvider.evidence_class, 'PROVIDER_METRIC');
  assert.equal(approvedProvider.provenance.provider, 'synthetic-provider');
  assert.equal(approvedProvider.provenance.source_property, 'synthetic-property');

  const estimateClaim = byText('تقدير مشغل');
  assert.equal(estimateClaim.evidence_class, 'OPERATOR_ESTIMATE');
  assert.match(estimateClaim.explanation, /operator estimate/);
  const approvedEstimate = await engine.claims.review(article.id, estimateClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'estimate explicitly labeled',
  });
  assert.equal(approvedEstimate.verification_status, 'APPROVED');

  // A MISSING claim never becomes approved.
  const missingBrief = await approvedBrief(engine, topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-missing/',
    required_claims: [{ text: 'ادعاء بلا دليل' }],
  });
  const missingGen = await engine.generation.generateFromBrief(missingBrief.id, { actor: 'operator-1' });
  const missingClaim = missingGen.claims.find((c) => c.claim_type === 'qualitative');
  await assert.rejects(engine.claims.review(missingGen.article.id, missingClaim.id, {
    decision: 'approve', actor: 'reviewer-1', note: 'no evidence',
  }), /cannot be approved/);
});

test('P08 validation: deterministic pass/fail, snapshot hashes, append-only runs, defect detection', async () => {
  const engine = await testEngine();
  const { topic, statistic } = await approvedStatistic(engine);
  const draft = await governedDraft(engine, topic.id);
  const articleId = draft.article.id;

  // Before claim approval every run fails but is recorded.
  const failedBefore = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(failedBefore.decision, 'fail');
  assert.ok(failedBefore.report.failed_checks.some((c) => c.id === 'claim_evidence_integrity'));
  assert.ok(failedBefore.critical_failures > 0);

  // Approve claims then validate: deterministic pass bound to current hashes.
  for (const claim of await engine.claims.claimsOfArticle(articleId)) {
    await engine.claims.review(articleId, claim.id, {
      decision: 'approve', actor: 'reviewer-1', note: 'test approval',
    });
  }
  const passed = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(passed.decision, 'pass', JSON.stringify(passed.report.failed_checks));
  const article = await engine.repos.articles.byId(articleId);
  const claims = await engine.claims.claimsOfArticle(articleId);
  const hashes = computeArticleHashes(article, claims);
  assert.equal(passed.content_sha256, hashes.content_sha256);
  assert.equal(passed.seo_sha256, hashes.seo_sha256);
  assert.equal(passed.claim_map_hash, hashes.claim_map_hash);
  assert.equal(passed.snapshot_sha256, hashes.snapshot_sha256);
  assert.match(passed.report_hash, /^[a-f0-9]{64}$/);
  assert.equal(passed.report.validation_version, 'editorial-validator/1.0.0');

  // Validation runs are append-only.
  await assert.rejects(engine.store.update('research_editorial_validation_runs', passed.id, { decision: 'fail' }),
    /append-only/);
  await assert.rejects(engine.store.delete('research_editorial_validation_runs', passed.id), /append-only/);

  // Unsupported number in content fails numeric coverage.
  const originalHtml = article.content_html;
  await engine.repos.articles.update(articleId, {
    content_html: `${originalHtml}\n<p>999% من الشركات (رقم غير مدعوم)</p>`,
  });
  const numericFail = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(numericFail.decision, 'fail');
  assert.ok(numericFail.report.failed_checks.some((c) => c.id === 'numeric_claim_coverage'));

  // Heading skip fails heading hierarchy.
  await engine.repos.articles.update(articleId, {
    content_html: originalHtml.replace('<h2>جدول الإحصائيات</h2>', '<h4>جدول الإحصائيات</h4>'),
  });
  const headingFail = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(headingFail.decision, 'fail');
  assert.ok(headingFail.report.failed_checks.some((c) => c.id === 'heading_hierarchy'));

  // Unsafe HTML and javascript: URLs fail safety checks.
  await engine.repos.articles.update(articleId, {
    content_html: `${originalHtml}\n<a href="javascript:alert(1)">x</a><script>alert(1)</script>`,
  });
  const unsafeFail = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(unsafeFail.decision, 'fail');
  assert.ok(unsafeFail.report.failed_checks.some((c) => c.id === 'html_safety'));
  assert.ok(unsafeFail.report.failed_checks.some((c) => c.id === 'internal_link_relevance'));

  // Restoring content reproduces the same passing snapshot deterministically.
  await engine.repos.articles.update(articleId, { content_html: originalHtml });
  const restored = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(restored.decision, 'pass');
  assert.equal(restored.content_sha256, passed.content_sha256);

  // Legacy article without brief/claims fails completeness and claim map checks.
  const legacy = await engine.articles.generateArticle(topic.id, { actor: 'operator-1', slug: 'legacy-p08-check' });
  const legacyRun = await engine.validation.validate(legacy.id, { actor: 'operator-1' });
  assert.equal(legacyRun.decision, 'fail');
  assert.ok(legacyRun.report.failed_checks.some((c) => c.id === 'brief_completeness'));
  assert.ok(legacyRun.report.failed_checks.some((c) => c.id === 'claim_map_present'));
  assert.equal(statistic.verification_status, 'APPROVED_FOR_PUBLICATION');
});

test('P08 approval: version/hash bound, reviewer-only, requires passing validation, idempotent and append-only', async () => {
  const engine = await testEngine();
  const { topic } = await approvedStatistic(engine);
  const draft = await governedDraft(engine, topic.id);
  const articleId = draft.article.id;
  for (const claim of await engine.claims.claimsOfArticle(articleId)) {
    await engine.claims.review(articleId, claim.id, { decision: 'approve', actor: 'reviewer-1', note: 'ok' });
  }

  await assert.rejects(engine.approvals.decide(articleId, {
    decision: 'APPROVED', actor: 'operator-1', notes: 'operator cannot approve',
  }), /not permitted/);
  await assert.rejects(engine.approvals.decide(articleId, {
    decision: 'APPROVED', actor: 'reviewer-1', notes: 'no validation yet',
  }), /validation has not passed/);

  const run = await engine.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(run.decision, 'pass');
  const approval = await engine.approvals.decide(articleId, {
    decision: 'APPROVED', actor: 'reviewer-1', notes: 'editorial approval for test',
  });
  assert.equal(approval.decision, 'APPROVED');
  assert.equal(approval.reviewer, 'reviewer-1');
  assert.equal(approval.reviewer_role, 'reviewer');
  assert.equal(approval.validation_run_id, run.id);
  assert.equal(approval.validation_report_hash, run.report_hash);
  assert.equal(approval.snapshot_sha256, run.snapshot_sha256);
  assert.equal(approval.claim_count, 1);

  const again = await engine.approvals.decide(articleId, {
    decision: 'APPROVED', actor: 'reviewer-1', notes: 'duplicate submission',
  });
  assert.equal(again.deduplicated, true);
  assert.equal(again.id, approval.id);
  assert.equal(await engine.store.count('research_article_approvals', {
    where: [['article_id', 'eq', articleId]],
  }), 1);
  await assert.rejects(engine.store.update('research_article_approvals', approval.id, { decision: 'REJECTED' }),
    /append-only/);
  await assert.rejects(engine.store.delete('research_article_approvals', approval.id), /append-only/);

  const active = await engine.approvals.currentApproval(articleId);
  assert.equal(active.active_approval.id, approval.id);
  assert.equal(active.passing_validation_run_id, run.id);

  // Approval for a changed snapshot is refused.
  const engine2 = await testEngine();
  const secondTopic = await approvedStatistic(engine2);
  const second = await governedDraft(engine2, secondTopic.topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-changed/',
  });
  for (const claim of await engine2.claims.claimsOfArticle(second.article.id)) {
    await engine2.claims.review(second.article.id, claim.id, { decision: 'approve', actor: 'reviewer-1', note: 'ok' });
  }
  const secondRun = await engine2.validation.validate(second.article.id, { actor: 'operator-1' });
  assert.equal(secondRun.decision, 'pass', JSON.stringify(secondRun.report.failed_checks));
  const secondArticle = await engine2.repos.articles.byId(second.article.id);
  await engine2.repos.articles.update(second.article.id, {
    content_html: `${secondArticle.content_html}\n<p>تغيير بعد التحقق</p>`,
  });
  await assert.rejects(engine2.approvals.decide(second.article.id, {
    decision: 'APPROVED', actor: 'reviewer-1', notes: 'stale validation',
  }), /validation has not passed/);

  // Rejection requires a note and is recorded.
  await assert.rejects(engine2.approvals.decide(second.article.id, {
    decision: 'REJECTED', actor: 'reviewer-1', notes: '',
  }), /requires a note/);
  const rejected = await engine2.approvals.decide(second.article.id, {
    decision: 'REJECTED', actor: 'reviewer-1', notes: 'content changed after validation',
  });
  assert.equal(rejected.decision, 'REJECTED');
});

test('P08 publish gate: reviewer RBAC, claim/validation/approval snapshot, staleness and regeneration invalidation', async () => {
  const engine = await testEngine();
  const { topic, statistic } = await approvedStatistic(engine);

  // Draft with claims not yet approved fails closed.
  const draft = await governedDraft(engine, topic.id);
  await assert.rejects(engine.articles.publishArticle(draft.article.id, { actor: 'operator-1' }),
    /not permitted|not APPROVED|editorial approval required|publish refused/);
  await assert.rejects(engine.articles.publishArticle(draft.article.id, { actor: 'reviewer-1' }),
    /not APPROVED; publish refused/);

  for (const claim of await engine.claims.claimsOfArticle(draft.article.id)) {
    await engine.claims.review(draft.article.id, claim.id, { decision: 'approve', actor: 'reviewer-1', note: 'ok' });
  }
  // Claims approved but no passing validation yet.
  await assert.rejects(engine.articles.publishArticle(draft.article.id, { actor: 'reviewer-1' }),
    /validation has not passed/);
  await engine.validation.validate(draft.article.id, { actor: 'operator-1' });
  // Passing validation but no approval yet.
  await assert.rejects(engine.articles.publishArticle(draft.article.id, { actor: 'reviewer-1' }),
    /no active editorial approval/);
  await assert.rejects(engine.articles.publishArticle(draft.article.id, { actor: 'operator-1' }),
    /not permitted/);

  const approval = await engine.approvals.decide(draft.article.id, {
    decision: 'APPROVED', actor: 'reviewer-1', notes: 'approved for publication',
  });
  const published = await engine.articles.publishArticle(draft.article.id, { actor: 'reviewer-1' });
  assert.equal(published.publication_status, 'published');
  assert.ok(published.published_at);
  assert.ok(published.next_review_at > published.published_at);
  assert.equal((await engine.approvals.listApprovals(published.id)).data[0].id, approval.id);

  // Regeneration bumps the version and records an append-only invalidation.
  const regenerated = await engine.generation.generateFromBrief(draft.brief.id, { actor: 'operator-1' });
  assert.equal(regenerated.article.article_version, 2);
  assert.equal(regenerated.article.publication_status, 'in_review');
  const history = await engine.approvals.listApprovals(published.id);
  const prior = history.data.find((row) => row.id === approval.id);
  assert.equal(prior.invalidated, true);
  assert.match(prior.invalidation.reason, /regenerated/);
  await assert.rejects(engine.articles.publishArticle(published.id, { actor: 'reviewer-1' }),
    /not APPROVED; publish refused/);
  const invalidationRows = await engine.store.select('research_article_approval_invalidations', {
    where: [['approval_id', 'eq', approval.id]],
  });
  assert.equal(invalidationRows.length, 1);
  await assert.rejects(engine.store.update('research_article_approval_invalidations', invalidationRows[0].id, {
    reason: 'tampered',
  }), /append-only/);

  // Legacy article (no brief, no claim map) cannot publish even for a reviewer.
  const legacy = await engine.articles.generateArticle(topic.id, { actor: 'operator-1', slug: 'legacy-publish-gate' });
  await assert.rejects(engine.articles.publishArticle(legacy.id, { actor: 'reviewer-1' }),
    /no claim map|editorial approval required/);
  assert.equal((await engine.repos.articles.byId(legacy.id)).publication_status, 'draft');

  // Content edit after approval/validation invalidates the snapshot gate.
  const child = await testEngine();
  const childTopic = await approvedStatistic(child);
  const third = await governedDraft(child, childTopic.topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-tamper/',
  });
  await approveGovernedArticle(child, third.article.id);
  const current = await child.repos.articles.byId(third.article.id);
  await child.repos.articles.update(third.article.id, {
    content_html: `${current.content_html}\n<p>تعديل غير معتمد</p>`,
  });
  await assert.rejects(child.articles.publishArticle(third.article.id, { actor: 'reviewer-1' }),
    /validation has not passed/);

  // Cited statistic going stale still blocks publish.
  const staleEngine = await testEngine();
  const staleData = await approvedStatistic(staleEngine);
  const fourth = await governedDraft(staleEngine, staleData.topic.id, {
    proposed_canonical: 'https://example.com/research/shadow-ai-stale/',
  });
  await approveGovernedArticle(staleEngine, fourth.article.id);
  await staleEngine.verification.transition(
    await staleEngine.repos.statistics.byId(staleData.statistic.id), 'STALE', 'op', 'test stale');
  await assert.rejects(staleEngine.articles.publishArticle(fourth.article.id, { actor: 'reviewer-1' }),
    /not approved; publish refused/);
});

test('P08 defects fixed: no arbitrary product link, citation numbering preserved, script-safe JSON-LD, approved-only Dataset, gated sitemap', async () => {
  // No last-link fallback when nothing matches context.
  const links = productLinksFor({ title: 'موضوع', slug: 'topic' }, [{ metric_name: 'مؤشر' }], [
    { keywords: ['no-match'], label: 'منتج', path: '/products/test/' },
  ]);
  assert.deepEqual(links, []);
  const matched = productLinksFor({ title: 'Shadow AI', slug: 'shadow-ai' }, [{ metric_name: 'x' }], [
    { keywords: ['shadow ai'], label: 'منتج', path: '/products/test/' },
    { keywords: ['other'], label: 'آخر', path: '/products/other/' },
  ]);
  assert.deepEqual(matched.map((l) => l.path), ['/products/test/']);

  // Methodology citation numbering keeps the original citation index when the
  // first statistic has no methodology text.
  const engine = await testEngine();
  const { topic, source } = await seedTopicAndSource(engine);
  const baseStat = {
    topic_id: topic.id, source_id: source.id, metric_name: 'أول مؤشر',
    metric_value: 42, metric_unit: '%', metric_definition: '', population: null,
    geography: 'Saudi Arabia', sample_size: null, methodology: null,
    observation_start: null, observation_end: null, publication_date: '2026-01-15',
    source_excerpt: '42% of participating enterprises reported shadow AI use by employees',
    source_url: 'https://example.gov.sa/report', verification_status: 'APPROVED_FOR_PUBLICATION',
    approved_by: 'operator-1', approved_at: '2026-12-29T00:00:00.000Z',
  };
  await engine.repos.statistics.create(baseStat);
  await engine.repos.statistics.create({
    ...baseStat, metric_name: 'ثاني مؤشر', metric_value: 7, methodology: 'منهجية المؤشر الثاني',
  });
  const legacy = await engine.articles.generateArticle(topic.id, { actor: 'operator-1' });
  assert.match(legacy.content_html, /<li>\[2\] منهجية المؤشر الثاني<\/li>/);
  assert.doesNotMatch(legacy.content_html, /<li>\[1\] منهجية المؤشر الثاني<\/li>/);

  // JSON-LD is script-embedding safe and escapes closing tags.
  const hostile = '</script><script>alert(1)</script>';
  const serialized = serializeJsonLd([{ '@context': 'https://schema.org', name: hostile }]);
  assert.ok(!serialized.includes('<'));
  assert.ok(!serialized.includes('>'));
  assert.equal(JSON.parse(serialized)[0].name, hostile);

  const approvedStat = { id: 's1', verification_status: 'APPROVED_FOR_PUBLICATION', metric_name: 'metric', metric_value: 42, metric_unit: '%', source_url: 'https://example.gov.sa/report' };
  const draftStat = { id: 's2', verification_status: 'VERIFIED', metric_name: 'draft metric', metric_value: 9, metric_unit: '%', source_url: 'https://example.gov.sa/report' };
  const seoDraft = buildSeo({
    siteOrigin: 'https://example.com', brandName: 'Test Brand',
    article: {
      title: hostile, description: 'desc', canonical_url: 'https://example.com/research/x/', slug: 'x',
      language: 'ar', published_at: null, updated_at: '2026-12-29T00:00:00.000Z',
    },
    topic: { title: 'Topic' },
    statistics: [approvedStat, draftStat],
  });
  const dataset = seoDraft.json_ld.find((n) => n['@type'] === 'Dataset');
  assert.equal(dataset.variableMeasured.length, 1);
  assert.equal(dataset.variableMeasured[0].name, 'metric');
  const articleNode = seoDraft.json_ld.find((n) => n['@type'] === 'Article');
  assert.equal(articleNode.datePublished, undefined);
  assert.equal(seoDraft.open_graph['article:published_time'], undefined);
  assert.ok(!serializeJsonLd(seoDraft.json_ld).includes('</script'));

  // Sitemap lists only published, approved articles.
  const sitemap = sitemapEntries([
    { id: 'a1', publication_status: 'published', published_at: '2026-12-29T00:00:00.000Z', content_html: '<p>x</p>', canonical_url: 'https://example.com/research/a1/', last_reviewed_at: '2026-12-29T00:00:00.000Z' },
    { id: 'a2', publication_status: 'published', published_at: '2026-12-29T00:00:00.000Z', content_html: '<p>x</p>', canonical_url: 'https://example.com/research/a2/' },
    { id: 'a3', publication_status: 'draft', published_at: null, content_html: '<p>x</p>', canonical_url: 'https://example.com/research/a3/', last_reviewed_at: '2026-12-29T00:00:00.000Z' },
  ], { approvedArticleIds: new Set(['a1', 'a3']) });
  assert.deepEqual(sitemap.map((e) => e.loc), ['https://example.com/research/a1/']);
});

test('P08 API: RBAC separated governed flow over content routes', async () => {
  const engine = await testEngine();
  const router = createRouter(engine.platform);
  const { topic } = await approvedStatistic(engine);

  const created = await router.handle({
    method: 'POST', path: '/api/content/briefs', headers: engine.auth.operator,
    body: briefInput(topic.id),
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.status, 'draft');

  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/content/briefs/${created.json.id}/transition`,
    headers: engine.auth.operator, body: { decision: 'approved' },
  }), /not permitted/);
  const submitted = await router.handle({
    method: 'POST', path: `/api/content/briefs/${created.json.id}/transition`,
    headers: engine.auth.operator, body: { decision: 'submit_review' },
  });
  assert.equal(submitted.json.status, 'in_review');
  const approved = await router.handle({
    method: 'POST', path: `/api/content/briefs/${created.json.id}/transition`,
    headers: engine.auth.reviewer, body: { decision: 'approved', reason: 'API test approval' },
  });
  assert.equal(approved.json.status, 'approved');
  assert.equal(approved.json.reviewed_by, 'reviewer-1');

  const generated = await router.handle({
    method: 'POST', path: `/api/content/briefs/${created.json.id}/generate`,
    headers: engine.auth.operator, body: {},
  });
  assert.equal(generated.status, 201);
  const articleId = generated.json.article.id;
  assert.equal(generated.json.claims.length, 1);
  assert.deepEqual(generated.json.evidence_gaps, []);

  const claimsRes = await router.handle({
    method: 'GET', path: `/api/content/articles/${articleId}/claims`, headers: engine.auth.operator,
  });
  assert.equal(claimsRes.status, 200);
  const claimId = claimsRes.json[0].id;
  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/content/articles/${articleId}/claims/${claimId}/review`,
    headers: engine.auth.operator, body: { decision: 'approve', note: 'operator attempt' },
  }), /not permitted/);
  const claimApproved = await router.handle({
    method: 'POST', path: `/api/content/articles/${articleId}/claims/${claimId}/review`,
    headers: engine.auth.reviewer, body: { decision: 'approve', note: 'API claim approval' },
  });
  assert.equal(claimApproved.json.verification_status, 'APPROVED');

  const validationRes = await router.handle({
    method: 'POST', path: `/api/content/articles/${articleId}/validate`, headers: engine.auth.operator,
  });
  assert.equal(validationRes.status, 201);
  assert.equal(validationRes.json.decision, 'pass', JSON.stringify(validationRes.json.report.failed_checks));

  const latestRes = await router.handle({
    method: 'GET', path: `/api/content/articles/${articleId}/validations/latest`, headers: engine.auth.reviewer,
  });
  assert.equal(latestRes.json.id, validationRes.json.id);

  await assert.rejects(() => router.handle({
    method: 'POST', path: `/api/content/articles/${articleId}/approval`,
    headers: engine.auth.operator, body: { decision: 'APPROVED', notes: 'operator attempt' },
  }), /not permitted/);
  const approvalRes = await router.handle({
    method: 'POST', path: `/api/content/articles/${articleId}/approval`,
    headers: engine.auth.reviewer, body: { decision: 'APPROVED', notes: 'API editorial approval' },
  });
  assert.equal(approvalRes.status, 201);
  assert.equal(approvalRes.json.decision, 'APPROVED');

  const currentRes = await router.handle({
    method: 'GET', path: `/api/content/articles/${articleId}/approval/current`, headers: engine.auth.operator,
  });
  assert.equal(currentRes.json.active_approval.id, approvalRes.json.id);

  await assert.rejects(() => router.handle({
    method: 'POST', path: '/api/research/publish-article', headers: engine.auth.operator,
    body: { article_id: articleId },
  }), /not permitted/);
  const published = await router.handle({
    method: 'POST', path: '/api/research/publish-article', headers: engine.auth.reviewer,
    body: { article_id: articleId },
  });
  assert.equal(published.status, 200);
  assert.equal(published.json.article.publication_status, 'published');

  const approvalsRes = await router.handle({
    method: 'GET', path: `/api/content/articles/${articleId}/approvals`, headers: engine.auth.operator,
  });
  assert.equal(approvalsRes.json.data.length, 1);
  assert.equal(approvalsRes.json.data[0].invalidated, false);
});
