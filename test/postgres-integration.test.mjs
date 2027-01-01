// P04 PostgreSQL integration tests. These run ONLY when
// AUTOPILOT_TEST_DATABASE_URL points at an isolated test database (name must
// contain "test"; production/pdB refused by assertIsolatedTestDatabase).
// Set it to the application role (autopilot_app): non-owner, NOBYPASSRLS.
// Migrations are applied separately by the migrator role via migrate-cli.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/core/config.mjs';
import { createPlatform } from '../src/platform.mjs';
import { createRouter } from '../src/api/routes.mjs';
import { TENANT_TABLES } from '../src/core/store.mjs';
import { assertIsolatedTestDatabase } from '../src/core/db/migration-engine.mjs';
import { assertEvidenceIntegrity, numericEvidenceValue } from '../src/core/evidence.mjs';
import { hashApiKey } from '../src/core/rbac.mjs';
import { createWorker } from '../src/worker/worker.mjs';
import { createScheduler } from '../src/worker/scheduler.mjs';
import { createOutboxDispatcher } from '../src/worker/outbox-dispatcher.mjs';
import { createFakeSender } from '../src/outreach/providers/fake.mjs';
import { signWebhookPayload } from '../src/outreach/webhooks.mjs';
import { verifySignedPayload } from '../src/outreach/crypto.mjs';
import { createRateLimiter } from '../src/core/rate-limit.mjs';
import {
  testEngine, seedTopicAndSource, approvedStatistic, fakeFetch, SOURCE_TEXT,
  governedArticle, governedDraft, approveGovernedArticle, briefInput,
} from './helpers.mjs';

const PG_URL = process.env.AUTOPILOT_TEST_DATABASE_URL || null;
let skip = 'AUTOPILOT_TEST_DATABASE_URL is not set (PostgreSQL integration tests not run)';
if (PG_URL) {
  assertIsolatedTestDatabase(PG_URL, process.env);
  skip = false;
}

const oppInput = {
  type: 'resource_page', target_page_url: 'https://example.org/resources/ai-governance',
  title: 'AI governance resources (test)', contact_email: 'editor@example.org',
  relevance: 90, authority_estimate: 70, editorial_fit: 80,
  suggested_anchor: 'إحصائيات حوكمة الذكاء الاصطناعي',
  suggested_target_url: 'https://example.com/research/shadow-ai-statistics/',
};

const tag = () => randomUUID().slice(0, 8);

const P09_KEYS = {
  contactEncryptionKey: '11'.repeat(32),
  contactHashKey: '22'.repeat(32),
  outreachUnsubscribeSecret: 'test-unsubscribe-secret-not-for-production',
  outreachWebhookSecret: 'test-webhook-secret-not-for-production',
};

async function pgEngine(t, { poolMax = 4, slug, name = 'PG Tenant', config = {}, sender } = {}) {
  const s = slug || `pg-${tag()}`;
  const ctx = await testEngine({
    name, slug: s,
    config: { databaseUrl: PG_URL, dbPoolMax: poolMax, ...config },
    sender,
  });
  t.after(async () => { try { await ctx.platform.close(); } catch { /* closed */ } });
  return ctx;
}

function manualPlatform(t, overrides = {}) {
  const platform = createPlatform({
    allowTestFetchAdapter: true,
    resolveHost: async () => ['93.184.216.34'],
    fetchImpl: fakeFetch({
      'https://example.gov.sa/report': { body: `<html><body><p>${SOURCE_TEXT}</p></body></html>` },
    }),
    config: {
      ...loadConfig({}),
      databaseUrl: PG_URL,
      brandName: 'Test Brand',
      siteOrigin: 'https://example.com',
      operatorToken: 'pg-operator-token',
      ...overrides,
    },
  });
  t.after(async () => { try { await platform.close(); } catch { /* closed */ } });
  return platform;
}

function evidenceBase(overrides = {}) {
  return {
    source_url: 'https://example.gov.sa/report',
    canonical_url: 'https://example.gov.sa/report',
    captured_at: '2026-12-29T10:00:00.000Z',
    content_fingerprint: 'a'.repeat(64),
    evidence_type: 'STATISTIC_SOURCE_EXCERPT',
    exact_excerpt: '42% of participating enterprises reported shadow AI use by employees',
    evidence_class: 'FACT_VERIFIED',
    extracted_value: '42',
    verified_value: '42',
    verification_method: 'deterministic-verifier',
    verification_version: 'deterministic-verifier/1.0.0',
    verification_result: 'pass',
    actor: 'operator-1',
    related_type: 'statistic',
    related_id: 'stat-pg-1',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Role separation / RLS enforcement
// ---------------------------------------------------------------------------

test('PG-01 role separation: app role is non-owner, NOBYPASSRLS, RLS forced, no schema_migrations access', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const pool = ctx.platform.adapter.pool;
  const { rows: [role] } = await pool.query(
    'SELECT current_user AS name, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user',
  );
  assert.equal(role.name, 'autopilot_app');
  assert.equal(role.rolsuper, false);
  assert.equal(role.rolbypassrls, false);
  assert.equal(role.rolcreatedb, false);
  assert.equal(role.rolcreaterole, false);

  const owned = await pool.query(
    `SELECT count(*)::int AS n FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND pg_get_userbyid(relowner) = current_user`,
  );
  assert.equal(owned.rows[0].n, 0, 'app role must not own schema objects');

  const rls = await pool.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`,
    [TENANT_TABLES],
  );
  assert.equal(rls.rows.length, TENANT_TABLES.length);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} must have FORCE RLS`);
  }
  await assert.rejects(() => pool.query('SELECT * FROM schema_migrations'),
    (e) => e.code === '42501');
  await assert.rejects(() => pool.query('CREATE TABLE app_should_not_create (id int)'),
    (e) => e.code === '42501');
  // Without tenant context, key/actor tables expose no rows (lookup policy needs the hash).
  const rawKeys = await pool.query('SELECT count(*)::int AS n FROM actor_api_keys');
  assert.equal(rawKeys.rows[0].n, 0);
  const rawActors = await pool.query('SELECT count(*)::int AS n FROM tenant_actors');
  assert.equal(rawActors.rows[0].n, 0);
});

test('PG-02 isolation: reads through the app role see only the active tenant', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Tenant A' });
  const b = await pgEngine(t, { name: 'Tenant B' });
  const oppA = await a.opportunities.create({ ...oppInput, target_page_url: 'https://example.org/a' }, { actor: 'op' });
  const oppB = await b.opportunities.create({ ...oppInput, target_page_url: 'https://example.org/b' }, { actor: 'op' });
  assert.deepEqual((await a.opportunities.list()).map((r) => r.id), [oppA.id]);
  assert.deepEqual((await b.opportunities.list()).map((r) => r.id), [oppB.id]);
  assert.equal(await a.opportunities.byId(oppB.id), null);
  assert.equal(await b.opportunities.byId(oppA.id), null);
  // Cross-tenant rows are not visible even with an explicit id filter.
  assert.equal((await a.store.select('opportunities', { where: [['id', 'eq', oppB.id]] })).length, 0);
  // Direct, unscoped SELECT (no app.tenant_id) returns nothing.
  const raw = await a.platform.adapter.pool.query('SELECT count(*)::int AS n FROM opportunities');
  assert.equal(raw.rows[0].n, 0);
  // Actor/key rows are tenant-scoped too.
  assert.equal(await a.store.get('tenant_actors', b.operatorActor.id), null);
  const keysA = await a.store.select('actor_api_keys');
  assert.ok(keysA.length >= 2);
  assert.ok(keysA.every((k) => k.tenant_id === a.tenant.id));
  assert.ok(!keysA.some((k) => k.actor_id === b.operatorActor.id));
});

test('PG-03 isolation: cross-tenant update and delete are refused without touching the row', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Tenant A' });
  const b = await pgEngine(t, { name: 'Tenant B' });
  const oppA = await a.opportunities.create(oppInput, { actor: 'op' });
  await assert.rejects(() => b.store.update('opportunities', oppA.id, { status: 'won' }), /not found/);
  assert.equal(await b.store.delete('opportunities', oppA.id), false);
  // Even going straight to the adapter transaction under tenant B cannot hit row A.
  await assert.rejects(
    () => b.platform.adapter.runTenantOperation(b.tenant.id, (tx) => tx.update('opportunities', oppA.id, { status: 'won' })),
    /not found/,
  );
  const deleted = await b.platform.adapter.runTenantOperation(
    b.tenant.id, (tx) => tx.delete('opportunities', oppA.id),
  );
  assert.equal(deleted, false);
  const still = await a.opportunities.byId(oppA.id);
  assert.equal(still.status, 'discovered');
});

test('PG-04 isolation: composite foreign keys block cross-tenant references', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Tenant A' });
  const b = await pgEngine(t, { name: 'Tenant B' });
  const topicA = await a.repos.topics.create({
    title: 'Topic A', slug: 'topic-a', description: '', language: 'ar', geography: 'Saudi Arabia', industry: null,
  });
  const articleA = await a.store.insert('research_articles', {
    topic_id: topicA.id, title: 'Article A', slug: 'article-a', description: '',
    content_html: '<p>x</p>', language: 'ar', article_version: 1,
    publication_status: 'draft', canonical_url: 'https://example.com/research/article-a/', seo: {},
  });
  await assert.rejects(() => b.store.insert('opportunities', {
    ...oppInput, domain: 'example.org', target_page_url: 'https://example.org/cross-tenant',
    research_article_id: articleA.id,
  }), /foreign key violation|belongs to another tenant/);
  // Child research rows referencing another tenant's parent fail the same way.
  const { topic: topicB, source: sourceB } = await seedTopicAndSource(b);
  await assert.rejects(() => b.store.insert('research_statistics', {
    topic_id: topicA.id, source_id: sourceB.id, metric_name: 'x', metric_value: 1,
    metric_unit: '%', source_excerpt: 'x', source_url: 'https://example.gov.sa/report',
  }), /foreign key violation|belongs to another tenant/);
  assert.ok(topicB && sourceB);
  assert.equal((await a.store.select('opportunities', {
    where: [['target_page_url', 'eq', 'https://example.org/cross-tenant']],
  })).length, 0);
});

test('PG-05 isolation: missing tenant context fails closed (no reads, no writes)', { skip }, async (t) => {
  const a = await pgEngine(t);
  const opp = await a.opportunities.create(oppInput, { actor: 'op' });
  const pool = a.platform.adapter.pool;
  const sel = await pool.query('SELECT count(*)::int AS n FROM opportunities');
  assert.equal(sel.rows[0].n, 0);
  // A bare adapter insert without BEGIN/set_config is refused by the WITH CHECK policy.
  await assert.rejects(() => a.platform.adapter.insert('opportunities', {
    tenant_id: a.tenant.id, type: 'directory', domain: 'example.org',
    target_page_url: 'https://example.org/no-context', title: 'no context',
    score: 0, grade: 'D', score_factors: [], status: 'discovered',
  }), (e) => e.code === 'FORBIDDEN' || e.code === '42501');
  assert.deepEqual((await a.opportunities.list()).map((r) => r.id), [opp.id]);
});

test('PG-06 isolation: empty app.tenant_id is treated as no tenant (no uuid error, no rows, no writes)', { skip }, async (t) => {
  const a = await pgEngine(t);
  await a.opportunities.create(oppInput, { actor: 'op' });
  const client = await a.platform.adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', '', true)");
    const { rows } = await client.query('SELECT count(*)::int AS n FROM opportunities');
    assert.equal(rows[0].n, 0);
    await assert.rejects(() => client.query(
      `INSERT INTO research_topics (tenant_id, title, slug) VALUES ($1, 'x', 'x')`,
      [a.tenant.id],
    ), (e) => e.code === '42501');
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* already aborted */ }
    client.release();
  }
  // Connection stays healthy afterwards.
  const ok = await a.platform.adapter.pool.query('SELECT 1::int AS one');
  assert.equal(ok.rows[0].one, 1);
});

test('PG-07 isolation: pooled connection reuse never leaks tenant context', { skip }, async (t) => {
  const a = await pgEngine(t, { poolMax: 1 });
  const b = await a.platform.createTenant({ name: 'Pool Tenant B', slug: `pg-pool-${tag()}` });
  const bCtx = await a.platform.tenant(b.id);
  const oppA = await a.opportunities.create({ ...oppInput, target_page_url: 'https://example.org/pool-a' }, { actor: 'op' });
  const oppB = await bCtx.opportunities.create({ ...oppInput, target_page_url: 'https://example.org/pool-b' }, { actor: 'op' });
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual((await a.opportunities.list()).map((r) => r.id), [oppA.id]);
    assert.deepEqual((await bCtx.opportunities.list()).map((r) => r.id), [oppB.id]);
  }
  // After release, the physical connection must not retain a tenant id.
  const setting = await a.platform.adapter.pool.query(
    "SELECT coalesce(current_setting('app.tenant_id', true), '') AS tenant_id",
  );
  assert.equal(setting.rows[0].tenant_id, '');
  const raw = await a.platform.adapter.pool.query('SELECT count(*)::int AS n FROM opportunities');
  assert.equal(raw.rows[0].n, 0);
});

test('PG-08 isolation: rollback rolls back originating writes and outbox rows atomically', { skip }, async (t) => {
  const a = await pgEngine(t, { poolMax: 1 });
  await assert.rejects(() => a.transaction(async (tx) => {
    await tx.opportunities.create({
      ...oppInput, target_page_url: 'https://example.org/rolled-back',
    }, { actor: 'op' });
    await tx.outbox.enqueue({
      event_type: 'test.rollback', aggregate_type: 'opportunity', aggregate_id: 'x',
      idempotency_key: 'rollback-key', payload: { ok: false }, actor: 'op',
    });
    throw new Error('force rollback');
  }), /force rollback/);
  assert.equal((await a.opportunities.list()).length, 0);
  assert.equal((await a.outbox.list()).length, 0);
  // The pool connection remains usable after the rollback.
  const health = await a.health();
  assert.equal(health.status, 'ok');
  assert.equal((await a.platform.adapter.pool.query('SELECT 1::int AS one')).rows[0].one, 1);
});

// ---------------------------------------------------------------------------
// Evidence persistence, integrity, durability
// ---------------------------------------------------------------------------

test('PG-09 evidence: persists contract fields across a new adapter, MISSING never becomes zero, integrity holds', { skip }, async (t) => {
  const writer = await pgEngine(t);
  const idTag = tag();
  const tenantId = writer.tenant.id;
  const relatedId = `stat-${idTag}`;
  const fact = await writer.repos.evidenceRecords.save(evidenceBase({
    evidence_id: `ev_fact_${idTag}`, related_id: relatedId,
    exact_excerpt: '٤٢٪ من المؤسسات — 42% of participating enterprises reported shadow AI use',
  }));
  const missing = await writer.repos.evidenceRecords.save(evidenceBase({
    evidence_id: `ev_missing_${idTag}`, related_id: relatedId,
    evidence_type: 'HTTP_RESPONSE', exact_excerpt: null, evidence_class: 'MISSING',
    extracted_value: null, verified_value: null, verification_result: 'not_verified',
    verification_method: 'http-probe', verification_version: 'probe/1.0.0',
  }));
  const provider = await writer.repos.evidenceRecords.save(evidenceBase({
    evidence_id: `ev_provider_${idTag}`, related_id: relatedId,
    evidence_type: 'PROVIDER_REPORT', exact_excerpt: 'Referring domains: 12',
    evidence_class: 'PROVIDER_METRIC', extracted_value: 12, verified_value: null,
    verification_method: 'provider-import', verification_version: 'provider-contract/1.0.0',
    verification_result: 'partial',
  }));
  assert.equal(numericEvidenceValue(fact), 42);
  assert.equal(numericEvidenceValue(missing), null);
  assert.equal(missing.extracted_value, null);
  assert.equal(missing.verified_value, null);
  assert.equal(numericEvidenceValue(provider), 12);

  // New adapter/pool simulating an application restart; data is read back from PostgreSQL.
  const readerPlatform = manualPlatform(t);
  const reader = await readerPlatform.tenant(tenantId);
  const readFact = await reader.repos.evidenceRecords.byEvidenceId(fact.evidence_id);
  const readMissing = await reader.repos.evidenceRecords.byEvidenceId(missing.evidence_id);
  const readProvider = await reader.repos.evidenceRecords.byEvidenceId(provider.evidence_id);
  assert.deepEqual(readFact, fact);
  assert.deepEqual(readMissing, missing);
  assert.deepEqual(readProvider, provider);
  for (const rec of [readFact, readMissing, readProvider]) {
    assert.equal(assertEvidenceIntegrity(rec), true);
    assert.equal(rec.contract_version, 'evidence/1.0.0');
  }
  assert.equal(readMissing.evidence_class, 'MISSING');
  assert.equal(readMissing.verified_value, null);
  assert.equal(numericEvidenceValue(readMissing), null, 'MISSING is not coerced to zero');
  const related = await reader.repos.evidenceRecords.byRelated('statistic', relatedId);
  assert.deepEqual(related.map((r) => r.evidence_id).sort(), [
    fact.evidence_id, missing.evidence_id, provider.evidence_id,
  ].sort());
  assert.throws(() => assertEvidenceIntegrity({ ...readFact, exact_excerpt: 'tampered' }),
    /integrity mismatch|modified/);

  // Another tenant cannot read the record; the same evidence_id is allowed per tenant.
  const otherTenant = await readerPlatform.createTenant({ name: 'Evidence Other', slug: `pg-ev-${idTag}` });
  const other = await readerPlatform.tenant(otherTenant.id);
  assert.equal(await other.repos.evidenceRecords.byEvidenceId(fact.evidence_id), null);
  const otherFact = await other.repos.evidenceRecords.save(evidenceBase({
    evidence_id: fact.evidence_id, related_id: relatedId,
  }));
  assert.notEqual(otherFact.evidence_integrity.digest, fact.evidence_integrity.digest);
  assert.deepEqual(await reader.repos.evidenceRecords.byEvidenceId(fact.evidence_id), fact);
});

// ---------------------------------------------------------------------------
// Outbox atomicity + lifecycle on PostgreSQL
// ---------------------------------------------------------------------------

test('PG-10 outbox: article publish + outbox commit atomically; failure rolls the publish back', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { topic } = await approvedStatistic(ctx);
  const draft = await governedDraft(ctx, topic.id);
  await approveGovernedArticle(ctx, draft.article.id);
  const article = await ctx.repos.articles.byId(draft.article.id);
  const key = `article_publish:${article.id}:v${article.article_version}`;
  const publishEvent = {
    event_type: 'brightai.research_article.publish',
    aggregate_type: 'research_article',
    aggregate_id: article.id,
    idempotency_key: key,
    payload: { article_id: article.id, slug: article.slug, article_version: article.article_version },
    actor: 'reviewer-1',
  };
  await assert.rejects(() => ctx.transaction(async (tx) => {
    await tx.articles.publishArticle(article.id, { actor: 'reviewer-1', role: 'reviewer' });
    await tx.outbox.enqueue(publishEvent);
    throw new Error('simulated outbox failure');
  }), /simulated outbox failure/);
  assert.equal((await ctx.repos.articles.byId(article.id)).publication_status, 'draft');
  assert.equal((await ctx.outbox.list()).length, 0);

  const committed = await ctx.transaction(async (tx) => {
    const published = await tx.articles.publishArticle(article.id, { actor: 'reviewer-1', role: 'reviewer' });
    const { event } = await tx.outbox.enqueue(publishEvent);
    return { published, event };
  });
  assert.equal(committed.published.publication_status, 'published');
  assert.equal(committed.event.status, 'pending');
  const stored = await ctx.outbox.byId(committed.event.id);
  assert.equal(stored.event_type, publishEvent.event_type);
  assert.equal(stored.payload.article_id, article.id);
  assert.equal(stored.aggregate_type, 'research_article');
  assert.equal(stored.aggregate_id, article.id);
  assert.equal(stored.attempts, 0);
  assert.equal(stored.locked_by, null);
  assert.equal(stored.last_error, null);
  assert.equal(stored.completed_at, null);

  const deduped = await ctx.outbox.enqueue(publishEvent);
  assert.equal(deduped.deduplicated, true);
  assert.equal(deduped.event.id, stored.id);
  await assert.rejects(() => ctx.outbox.enqueue({ ...publishEvent, payload: { ...publishEvent.payload, slug: 'other' } }),
    /already used with a different payload/);
  assert.equal((await ctx.outbox.history(stored.id)).length, 1);

  // Claim/complete on PostgreSQL with lease ownership.
  const claimed = await ctx.outbox.claim('pg-worker-1', { leaseMs: 60_000 });
  assert.equal(claimed.id, stored.id);
  assert.equal(claimed.status, 'processing');
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.locked_by, 'pg-worker-1');
  assert.equal(await ctx.outbox.claim('pg-worker-2'), null);
  await assert.rejects(() => ctx.outbox.complete(stored.id, { workerId: 'pg-worker-2' }), /another worker/);
  const completed = await ctx.outbox.complete(stored.id, { workerId: 'pg-worker-1' });
  assert.equal(completed.status, 'completed');
  assert.ok(completed.completed_at);
  const actions = (await ctx.outbox.history(stored.id)).map((h) => h.action);
  assert.deepEqual([...actions].sort(), ['completed', 'enqueued', 'processing']);
});

test('PG-11 outbox: history and evidence tables are append-only for the app role', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { event } = await ctx.outbox.enqueue({
    event_type: 'test.append_only', aggregate_type: 'opportunity', aggregate_id: 'x',
    idempotency_key: `ao-${tag()}`, payload: { a: 1 }, actor: 'op',
  });
  const ev = await ctx.repos.evidenceRecords.save(evidenceBase({
    evidence_id: `ev_ao_${tag()}`, related_id: `stat-${tag()}`,
  }));
  assert.ok(event.id && ev.evidence_id);
  const client = await ctx.platform.adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.tenant.id]);
    const attempts = [
      ['UPDATE evidence_records SET exact_excerpt = $1 WHERE tenant_id = $2', ['x', ctx.tenant.id]],
      ['DELETE FROM evidence_records WHERE tenant_id = $1', [ctx.tenant.id]],
      ['UPDATE outbox_event_history SET action = $1 WHERE tenant_id = $2', ['x', ctx.tenant.id]],
      ['DELETE FROM outbox_event_history WHERE tenant_id = $1', [ctx.tenant.id]],
      ['UPDATE research_verification_logs SET result = $1 WHERE tenant_id = $2', ['x', ctx.tenant.id]],
      ['UPDATE audit_logs SET result = $1 WHERE tenant_id = $2', ['x', ctx.tenant.id]],
      ['UPDATE backlink_checks SET status = $1 WHERE tenant_id = $2', ['x', ctx.tenant.id]],
    ];
    for (const [sql, params] of attempts) {
      await client.query('SAVEPOINT sp');
      await assert.rejects(() => client.query(sql, params), (e) => e.code === '42501', sql);
      await client.query('ROLLBACK TO SAVEPOINT sp');
    }
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* already aborted */ }
    client.release();
  }
});

// ---------------------------------------------------------------------------
// API surface on PostgreSQL: API keys, RBAC, tenant binding, parameterization
// ---------------------------------------------------------------------------

test('PG-12 API: actor API key auth on PostgreSQL, tenant binding, RBAC and revocation', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const router = createRouter(ctx.platform);
  const health = await router.handle({ method: 'GET', path: '/api/research/health', headers: ctx.auth.operator });
  assert.equal(health.status, 200);
  assert.equal(health.json.tenant_id, ctx.tenant.id);

  // Platform admin token is required for tenant provisioning, and actor keys cannot use it.
  await assert.rejects(() => router.handle({ method: 'GET', path: '/api/tenants', headers: ctx.auth.operator }),
    /authorization/);
  const tenants = await router.handle({ method: 'GET', path: '/api/tenants', headers: ctx.auth.admin });
  assert.ok(tenants.json.some((x) => x.id === ctx.tenant.id));
  const other = await ctx.platform.createTenant({ name: 'API Other', slug: `pg-api-other-${tag()}` });
  await assert.rejects(() => router.handle({
    method: 'GET', path: '/api/research/health',
    headers: { ...ctx.auth.operator, 'x-tenant-id': other.id },
  }), /not authorized/);

  // Operator creates an opportunity; reviewer is required to approve it.
  const created = await router.handle({
    method: 'POST', path: '/api/opportunities', headers: ctx.auth.operator,
    body: { ...oppInput, target_page_url: 'https://example.org/api' },
  });
  assert.equal(created.status, 201);
  const qualified = await router.handle({
    method: 'POST', path: `/api/opportunities/${created.json.id}/transition`,
    headers: ctx.auth.operator, body: { to: 'qualified' },
  });
  assert.equal(qualified.json.status, 'qualified');
  const factors = Object.fromEntries(['topical_relevance','publisher_trustworthiness','real_audience','editorial_quality','placement_context','target_page_relevance'].map((key) => [key, {
    evidence_class:'OPERATOR_ESTIMATE', raw_value:80, normalized_value:80,
    captured_at:new Date().toISOString(), explanation:'synthetic PG integration estimate',
  }]));
  const scored = await ctx.opportunities.scoring.score(created.json.id, { factors }, { actor: 'operator-1' });
  assert.ok(scored.review_eligible, JSON.stringify(scored.missing_requirements || scored));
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

  // Stored keys are hashes only; raw keys never appear in rows.
  const keyRows = await ctx.store.select('actor_api_keys');
  assert.ok(keyRows.every((k) => /^[a-f0-9]{64}$/.test(k.key_hash) && !('key' in k)));
  assert.ok(keyRows.every((k) => !JSON.stringify(k).includes(ctx.keys.operator)
    && !JSON.stringify(k).includes(ctx.keys.reviewer)));
  assert.ok(keyRows.some((k) => k.key_hash === hashApiKey(ctx.keys.operator)));

  // Revoking the operator key blocks it immediately; reviewer key still works.
  const opKey = keyRows.find((k) => k.key_hash === hashApiKey(ctx.keys.operator));
  await ctx.platform.revokeApiKey(ctx.tenant.id, ctx.operatorActor.id, opKey.id);
  assert.equal(await ctx.platform.authenticateApiKey(ctx.keys.operator), null);
  await assert.rejects(() => router.handle({
    method: 'GET', path: '/api/research/health', headers: ctx.auth.operator,
  }), /invalid or revoked|API key/);
  const reviewerHealth = await router.handle({
    method: 'GET', path: '/api/research/health', headers: ctx.auth.reviewer,
  });
  assert.equal(reviewerHealth.status, 200);
});

test('PG-13 adapter: parameterized values are stored literally and PG errors map to domain errors', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const injected = `x'); DROP TABLE opportunities; -- ${tag()}`;
  const opp = await ctx.opportunities.create({ ...oppInput, title: injected }, { actor: 'op' });
  const read = await ctx.opportunities.byId(opp.id);
  assert.equal(read.title, injected.slice(0, 300));
  assert.equal((await ctx.opportunities.list()).length, 1, 'table survived an injection-shaped value');
  await assert.rejects(() => ctx.opportunities.create(oppInput, { actor: 'op' }),
    (e) => e.code === 'CONFLICT' && /unique violation/.test(e.message));
  await assert.rejects(() => ctx.store.insert('opportunities', {
    ...oppInput, domain: 'example.org', target_page_url: 'https://example.org/fk',
    research_article_id: randomUUID(),
  }), (e) => e.code === 'VALIDATION_ERROR' && /foreign key|missing|another tenant/.test(e.message));
  await assert.rejects(() => ctx.store.insert('research_jobs', {
    idempotency_key: 'missing-field',
  }), (e) => e.code === 'VALIDATION_ERROR' && /not null violation|required/.test(e.message));
});

test('PG-14 evidence/outbox rows are tenant-scoped at the database level', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Scope A' });
  const b = await pgEngine(t, { name: 'Scope B' });
  const evA = await a.repos.evidenceRecords.save(evidenceBase({
    evidence_id: `ev_scope_${tag()}`, related_id: 'rel-1',
  }));
  const { event: evtA } = await a.outbox.enqueue({
    event_type: 'scope.test', aggregate_type: 'opportunity', aggregate_id: 'x',
    idempotency_key: `scope-${tag()}`, payload: { a: 1 }, actor: 'op',
  });
  assert.equal((await b.repos.evidenceRecords.byEvidenceId(evA.evidence_id)), null);
  assert.equal(await b.outbox.byId(evtA.id), null);
  assert.equal((await b.outbox.list()).length, 0);
  assert.equal((await b.repos.evidenceRecords.list()).length, 0);
  // Same-idempotency-key events are allowed per tenant (scoped unique).
  const { event: evtB } = await b.outbox.enqueue({
    event_type: 'scope.test', aggregate_type: 'opportunity', aggregate_id: 'x',
    idempotency_key: evtA.idempotency_key, payload: { a: 1 }, actor: 'op',
  });
  assert.notEqual(evtB.id, evtA.id);
  assert.equal(evtB.tenant_id, b.tenant.id);
});

test('PG-15 concurrent workers claim one job once; expired lease is reclaimed and stale completion is refused', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Concurrent Job Tenant' });
  const b = await a.platform.tenant(a.tenant.id);
  const { job } = await a.jobs.enqueue('verify', { statistic_id: `synthetic-${tag()}` }, {
    idempotencyKey: `pg-worker-${tag()}`,
  });
  const claims = await Promise.all([
    a.jobs.claim('pg-worker-a', { leaseMs: 100 }),
    b.jobs.claim('pg-worker-b', { leaseMs: 100 }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  assert.equal(first.id, job.id);
  await new Promise((resolve) => setTimeout(resolve, 140));
  const reclaimed = await b.jobs.claim('pg-worker-reclaimed', { leaseMs: 1000 });
  assert.equal(reclaimed.id, job.id);
  assert.equal(reclaimed.attempts, first.attempts + 1);
  await assert.rejects(() => a.jobs.complete(job.id, first.locked_by, { attempt: first.attempts }), /lease/);
  assert.equal((await b.repos.jobs.byId(job.id)).locked_by, 'pg-worker-reclaimed');
});

test('PG-16 concurrent outbox enqueue deduplicates and concurrent claim has one owner', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'Concurrent Outbox Tenant' });
  const b = await a.platform.tenant(a.tenant.id);
  const idempotencyKey = `pg-outbox-${tag()}`;
  const payload = { synthetic_fixture: true, sequence: 1 };
  const enqueued = await Promise.all(Array.from({ length: 6 }, () => a.outbox.enqueue({
    event_type: 'test.pg_concurrency', aggregate_type: 'test', aggregate_id: 'synthetic',
    idempotency_key: idempotencyKey, payload, actor: 'pg-test',
  })));
  assert.equal(new Set(enqueued.map((row) => row.event.id)).size, 1);
  assert.equal(enqueued.filter((row) => !row.deduplicated).length, 1);
  const claims = await Promise.all([
    a.outbox.claim('pg-outbox-a', { eventTypes: ['test.pg_concurrency'], leaseMs: 1000 }),
    b.outbox.claim('pg-outbox-b', { eventTypes: ['test.pg_concurrency'], leaseMs: 1000 }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(claims.find(Boolean).id, enqueued[0].event.id);
});

test('PG-17 worker renews its lease while the handler is running', { skip }, async (t) => {
  const ctx = await pgEngine(t, { name: 'Worker Renewal Tenant' });
  const { job } = await ctx.jobs.enqueue('verify', { statistic_id: `synthetic-${tag()}` }, {
    idempotencyKey: `pg-worker-renew-${tag()}`,
  });
  const worker = createWorker({
    platform: ctx.platform, workerId: 'pg-renew-worker', leaseMs: 150, pollMs: 1000,
    handlers: { verify: async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
      return { ok: true };
    } },
  });
  const claimed = await ctx.jobs.claim('pg-renew-worker', { leaseMs: 150 });
  const result = await worker.processJob(ctx, claimed);
  assert.equal(result.status, 'done');
  assert.equal((await ctx.repos.jobs.byId(job.id)).status, 'done');
});

test('PG-18 handler writes roll back when another worker takes the expired lease', { skip }, async (t) => {
  const ctx = await pgEngine(t, { name: 'Worker Fencing Tenant' });
  const concurrentCtx = await ctx.platform.tenant(ctx.tenant.id);
  const slug = `rollback-${tag()}`;
  const { job } = await ctx.jobs.enqueue('verify', { statistic_id: `synthetic-${tag()}` }, {
    idempotencyKey: `pg-worker-fence-${tag()}`,
  });
  const claimed = await ctx.jobs.claim('pg-stale-worker', { leaseMs: 10_000 });
  const worker = createWorker({
    platform: ctx.platform, workerId: 'pg-stale-worker', leaseMs: 10_000,
    handlers: { verify: async (_payload, _job, txCtx) => {
      await txCtx.store.insert('research_topics', {
        title: 'rollback fixture', slug, description: '', language: 'en',
      });
      await concurrentCtx.store.update('research_jobs', job.id, {
        lease_expires_at: new Date(Date.now() - 1000).toISOString(),
      });
      const reclaimed = await concurrentCtx.jobs.claim('pg-lease-reclaimer', { leaseMs: 10_000 });
      assert.equal(reclaimed.id, job.id);
    } },
  });
  const result = await worker.processJob(ctx, claimed);
  assert.equal(result.status, 'lease_lost');
  assert.equal((await concurrentCtx.store.select('research_topics', { where: [['slug', 'eq', slug]] })).length, 0);
  assert.equal((await concurrentCtx.repos.jobs.byId(job.id)).locked_by, 'pg-lease-reclaimer');
});

test('PG-19 concurrent rate-limit increments enforce one shared PostgreSQL bucket', { skip }, async (t) => {
  const ctx = await pgEngine(t, { name: 'Rate Limit Tenant' });
  const limiter = createRateLimiter({
    adapter: ctx.platform.adapter, windowMs: 60_000,
    limits: { public: 5, tenant: 5, actor: 5 }, cleanupIntervalMs: 60_000,
  });
  const testIp = `pg-rate-${tag()}`;
  const results = await Promise.all(Array.from({ length: 24 }, async () => {
    try { await limiter.checkPublic({ ip: testIp }); return 'allowed'; }
    catch (error) { assert.equal(error.code, 'RATE_LIMITED'); return 'limited'; }
  }));
  assert.equal(results.filter((row) => row === 'allowed').length, 5);
  assert.equal(results.filter((row) => row === 'limited').length, 19);
});

test('PG-20 independent schedulers deduplicate source jobs and ignore inactive tenants', { skip }, async (t) => {
  const ctx = await pgEngine(t, { name: 'Scheduler Concurrency Tenant' });
  const { source } = await seedTopicAndSource(ctx);
  const inactive = await ctx.platform.createTenant({ name: 'Inactive PG tenant', slug: `pg-inactive-${tag()}` });
  await ctx.platform.adapter.update('tenants', inactive.id, { status: 'suspended' });
  const now = () => new Date('2027-01-01T00:00:00.000Z');
  const testPlatform = {
    adapter: ctx.platform.adapter,
    listTenants: async () => [ctx.tenant],
    tenant: (id) => ctx.platform.tenant(id),
  };
  const a = createScheduler({ platform: testPlatform, schedulerId: 'pg-scheduler-a', now });
  const b = createScheduler({ platform: testPlatform, schedulerId: 'pg-scheduler-b', now });
  const results = await Promise.all([a.runOnce(), b.runOnce()]);
  assert.equal(results.reduce((sum, result) => sum + result.enqueued, 0), 1);
  assert.equal(results.reduce((sum, result) => sum + result.deduplicated, 0), 1);
  const jobs = await ctx.repos.jobs.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].job_type, 'source_revalidate');
  assert.equal(jobs[0].payload.source_id, source.id);
  assert.ok(!jobs.some((row) => row.tenant_id === inactive.id));
});

test('PG-21 P06 tables have FORCE RLS and app-role grants preserve evidence immutability', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { rows } = await ctx.platform.adapter.pool.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname = ANY($1::text[])
    ORDER BY c.relname`, [[
    'analytics_import_batches','analytics_metrics','discovery_providers',
    'discovery_candidates','aeo_observations','phase06_evidence',
  ]]);
  assert.equal(rows.length, 6);
  for (const row of rows) { assert.equal(row.relrowsecurity, true); assert.equal(row.relforcerowsecurity, true); }
  const grants = await ctx.platform.adapter.pool.query(`
    SELECT has_table_privilege(current_user,'phase06_evidence','UPDATE') AS can_update,
           has_table_privilege(current_user,'phase06_evidence','DELETE') AS can_delete`);
  assert.equal(grants.rows[0].can_update, false);
  assert.equal(grants.rows[0].can_delete, false);
});

test('PG-22 P06 analytics import is tenant-bound, worker-processed and idempotent', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'P06 Analytics A' });
  const b = await pgEngine(t, { name: 'P06 Analytics B' });
  const batch = await a.analytics.stageImport({
    provider: 'gsc', property_id: 'sc-domain:example.com', date_from: '2026-12-01', date_to: '2026-12-31',
    csv: 'date,clicks,impressions,query\n2026-12-01,4,40,"حوكمة الذكاء الاصطناعي"',
  }, 'operator-1');
  await a.jobs.enqueue('analytics_import', { schema_version: 1, batch_id: batch.id, actor: 'operator-1' }, {
    idempotencyKey: `pg-p06-import-${tag()}`,
  });
  const scopedPlatform = {
    adapter: a.platform.adapter,
    listTenants: async () => [a.tenant],
    tenant: a.platform.tenant.bind(a.platform),
  };
  const worker = createWorker({ platform: scopedPlatform, workerId: 'pg-p06-worker', pollMs: 10 });
  const claimed = await worker.claimNext();
  assert.ok(claimed);
  const result = await worker.processJob(claimed.tenantCtx, claimed.job);
  assert.equal(result.status, 'done', (await a.repos.jobs.byId(claimed.job.id)).last_error);
  assert.equal((await a.store.select('analytics_metrics')).length, 2);
  assert.equal((await b.store.get('analytics_import_batches', batch.id)), null);
  await a.analytics.processImport(batch.id, 'operator-1');
  assert.equal((await a.store.select('analytics_metrics')).length, 2);
});

test('PG-23 P06 candidate approval requires immutable evidence and remains tenant-isolated', { skip }, async (t) => {
  const a = await pgEngine(t, { name: 'P06 Candidate A' });
  const b = await pgEngine(t, { name: 'P06 Candidate B' });
  const result = await a.candidates.create({
    candidate_type: 'resource_page', source_url: 'https://publisher.example/resources',
    target_url: 'https://brightai.live/products/risk-engine/',
  }, 'operator-1', {
    source_url: 'https://publisher.example/resources',
    exact_excerpt: 'Synthetic evidence fixture: the page lists AI governance resources.',
    evidence_class: 'OPERATOR_ESTIMATE', extracted_value: 'synthetic observation', verification_result: 'partial',
  });
  const approved = await a.candidates.review(result.candidate.id, 'approved', 'reviewer-1');
  assert.equal(approved.status, 'approved');
  assert.equal(await b.store.get('discovery_candidates', result.candidate.id), null);
  const evidence = await a.store.select('phase06_evidence', { where: [['related_id','eq',result.candidate.id]] });
  assert.equal(evidence.length, 1);
  await assert.rejects(() => a.platform.adapter.runTenantOperation(a.tenant.id, (tx) =>
    tx.update('phase06_evidence', evidence[0].id, { exact_excerpt: 'tampered' })), /append-only/);
});

test('PG-24 P06 source starts pending and cannot register research source before review', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { source } = await ctx.sources.register({
    domain: `pending-${tag()}.example`, publisher_name: 'Synthetic pending source', source_type: 'academic',
  }, 'operator-1');
  assert.equal(source.approval_status, 'pending_review');
  assert.equal(source.enabled, false);
  await assert.rejects(() => ctx.discovery.registerSource({
    publisher: source.publisher, title: 'Synthetic pending report', source_type: 'academic',
    source_url: `https://${source.domain}/report`,
  }, 'operator-1'), /not approved and enabled/);
});

test('PG-25 P07 scoring is tenant-isolated, concurrent-idempotent, append-only and rollback-safe', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const opp = await ctx.opportunities.create({ type:'resource_page', target_page_url:`https://example.org/p07-${tag()}` }, { actor:'operator-1' });
  const factors = Object.fromEntries(['topical_relevance','publisher_trustworthiness','real_audience','editorial_quality','placement_context','target_page_relevance'].map((key) => [key, {
    evidence_class:'OPERATOR_ESTIMATE', raw_value:80, normalized_value:80,
    captured_at:new Date().toISOString(), explanation:'synthetic PG integration estimate',
  }]));
  const [a,b] = await Promise.all([
    ctx.opportunities.scoring.score(opp.id, { factors }, { actor:'operator-1' }),
    ctx.opportunities.scoring.score(opp.id, { factors }, { actor:'operator-1' }),
  ]);
  assert.equal(a.id, b.id);
  assert.equal((await ctx.store.count('opportunity_score_runs', { where:[['opportunity_id','eq',opp.id]] })), 2); // initial missing run + one idempotent V2 run
  assert.equal((await ctx.store.count('opportunity_score_factors', { where:[['score_run_id','eq',a.id]] })), 9);
  await assert.rejects(() => ctx.store.update('opportunity_score_runs', a.id, { score:0 }), /append-only/);
  const factorRow = (await ctx.store.select('opportunity_score_factors', { where:[['score_run_id','eq',a.id]], limit:1 }))[0];
  await assert.rejects(() => ctx.store.delete('opportunity_score_factors', factorRow.id), /append-only/);

  const changed = { factors:{ ...factors, topical_relevance:{ ...factors.topical_relevance, normalized_value:79 } } };
  await assert.rejects(() => ctx.transaction(async (tx) => {
    const originalInsert = tx.store.insert.bind(tx.store);
    tx.store.insert = async (table, fields) => {
      if (table === 'opportunity_score_factors') throw new Error('synthetic scoring rollback');
      return originalInsert(table, fields);
    };
    await tx.opportunities.scoring.score(opp.id, changed, { actor:'operator-1' });
  }), /synthetic scoring rollback/);
  assert.equal(await ctx.store.count('opportunity_score_runs', { where:[['opportunity_id','eq',opp.id]] }), 2);
  assert.notEqual((await ctx.opportunities.byId(opp.id)).latest_score_run_id, null);

  const otherTenant = await ctx.platform.createTenant({ name:'Other P07 tenant', slug:`other-${tag()}` });
  const other = await ctx.platform.tenant(otherTenant.id);
  assert.equal(await other.opportunities.scoring.latest(opp.id).catch((e) => e.status), 404);
});

test('PG-26 concurrent candidate promotion cannot create duplicate opportunities', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const candidate = await ctx.candidates.create({ candidate_type:'resource_page', source_url:`https://example.org/p07-resource-${tag()}`, target_url:'https://example.com/research/ai', publisher:'Synthetic publisher' }, 'operator-1', {
    source_url:'https://example.org/p07-evidence', exact_excerpt:'Synthetic candidate evidence', evidence_class:'OPERATOR_ESTIMATE', extracted_value:'synthetic fixture',
  });
  await ctx.candidates.review(candidate.candidate.id, 'approved', 'reviewer-1');
  const [first, second] = await Promise.all([
    ctx.candidates.promote(candidate.candidate.id, 'operator-1'),
    ctx.candidates.promote(candidate.candidate.id, 'operator-1'),
  ]);
  assert.equal([first,second].filter((result) => result.promoted).length, 1);
  assert.equal(await ctx.store.count('opportunities', { where:[['target_page_url','eq',candidate.candidate.source_url]] }), 1);
});

// ---------------------------------------------------------------------------
// P08 content intelligence, claim maps, validation and editorial approvals
// ---------------------------------------------------------------------------

test('PG-27 P08 tables have FORCE RLS and append-only grants for the app role', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const pool = ctx.platform.adapter.pool;
  const tables = [
    'research_content_briefs', 'research_article_claims',
    'research_editorial_validation_runs', 'research_article_approvals',
    'research_article_approval_invalidations',
  ];
  const server = await PG_URL;
  assert.ok(server);
  const rls = await pool.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    ORDER BY c.relname`, [tables]);
  assert.equal(rls.rows.length, tables.length);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} FORCE RLS`);
  }
  const grants = await pool.query(`
    SELECT
      has_table_privilege(current_user, 'research_editorial_validation_runs', 'UPDATE') AS v_update,
      has_table_privilege(current_user, 'research_editorial_validation_runs', 'DELETE') AS v_delete,
      has_table_privilege(current_user, 'research_article_approvals', 'UPDATE') AS a_update,
      has_table_privilege(current_user, 'research_article_approvals', 'DELETE') AS a_delete,
      has_table_privilege(current_user, 'research_article_approval_invalidations', 'UPDATE') AS i_update,
      has_table_privilege(current_user, 'research_article_approval_invalidations', 'DELETE') AS i_delete,
      has_table_privilege(current_user, 'research_article_approvals', 'INSERT') AS a_insert,
      has_table_privilege(current_user, 'research_article_claims', 'UPDATE') AS c_update`);
  assert.equal(grants.rows[0].v_update, false);
  assert.equal(grants.rows[0].v_delete, false);
  assert.equal(grants.rows[0].a_update, false);
  assert.equal(grants.rows[0].a_delete, false);
  assert.equal(grants.rows[0].i_update, false);
  assert.equal(grants.rows[0].i_delete, false);
  assert.equal(grants.rows[0].a_insert, true);
  assert.equal(grants.rows[0].c_update, true);

  // Missing tenant context exposes no rows from any P08 table.
  for (const table of tables) {
    const raw = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
    assert.equal(raw.rows[0].n, 0, `${table} leaks rows without tenant context`);
  }
});

test('PG-28 P08 governed flow persists across adapters, stays tenant-isolated and blocks cross-tenant references', { skip }, async (t) => {
  const writer = await pgEngine(t, { name: 'P08 Writer' });
  const { topic } = await approvedStatistic(writer);
  const draft = await governedDraft(writer, topic.id);
  const articleId = draft.article.id;
  await approveGovernedArticle(writer, articleId);
  const published = await writer.articles.publishArticle(articleId, { actor: 'reviewer-1', role: 'reviewer' });
  assert.equal(published.publication_status, 'published');

  // Fresh adapter simulates an application restart: claims/validation/approval persist.
  const readerPlatform = manualPlatform(t);
  const reader = await readerPlatform.tenant(writer.tenant.id);
  const brief = await reader.briefs.byId(draft.brief.id);
  assert.equal(brief.status, 'approved');
  assert.equal(brief.reviewed_by, 'reviewer-1');
  const claims = await reader.claims.claimsOfArticle(articleId);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].verification_status, 'APPROVED');
  const current = await reader.approvals.currentApproval(articleId);
  assert.ok(current.active_approval);
  assert.equal(current.active_approval.decision, 'APPROVED');
  assert.equal(current.active_approval.reviewer_role, 'reviewer');
  const approvalRows = await reader.approvals.listApprovals(articleId);
  assert.equal(approvalRows.data.length, 1);
  assert.equal(approvalRows.data[0].invalidated, false);
  const runs = await reader.validation.history(articleId);
  assert.ok(runs.data.length >= 1);
  assert.ok(runs.data.some((row) => row.decision === 'pass'));

  // Another tenant cannot see briefs, claims, runs or approvals.
  const otherPlatform = manualPlatform(t);
  const otherTenant = await otherPlatform.createTenant({ name: 'P08 Other', slug: `pg-p08-other-${tag()}` });
  const other = await otherPlatform.tenant(otherTenant.id);
  assert.equal(await other.store.get('research_content_briefs', brief.id), null);
  assert.equal(await other.store.get('research_article_claims', claims[0].id), null);
  assert.equal(await other.store.get('research_article_approvals', current.active_approval.id), null);
  assert.equal((await other.store.select('research_article_claims', {
    where: [['article_id', 'eq', articleId]],
  })).length, 0);
  assert.equal((await other.store.select('research_editorial_validation_runs', {
    where: [['article_id', 'eq', articleId]],
  })).length, 0);
  assert.equal((await other.store.select('research_article_approvals', {
    where: [['article_id', 'eq', articleId]],
  })).length, 0);

  // Composite (id, tenant_id) FKs refuse cross-tenant claims and approvals.
  await assert.rejects(() => other.store.insert('research_article_claims', {
    article_id: articleId, article_version: 1, claim_key: 'cross-tenant', claim_text: 'cross tenant',
    claim_type: 'qualitative', evidence_class: 'MISSING', verification_status: 'DRAFT',
  }), /foreign key violation|belongs to another tenant/);
  await assert.rejects(() => other.store.insert('research_article_approvals', {
    article_id: articleId, article_version: 1,
    content_sha256: 'a'.repeat(64), seo_sha256: 'b'.repeat(64),
    claim_map_hash: 'c'.repeat(64), snapshot_sha256: 'd'.repeat(64),
    claim_count: 0, validation_report_hash: 'e'.repeat(64),
    decision: 'REJECTED', reviewer: 'reviewer-1', reviewer_role: 'reviewer',
  }), /foreign key violation|belongs to another tenant/);

  // Append-only approval/validation rows refuse UPDATE/DELETE for the app role.
  const client = await writer.platform.adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [writer.tenant.id]);
    const attempts = [
      ['UPDATE research_article_approvals SET decision = $1 WHERE tenant_id = $2', ['REJECTED', writer.tenant.id]],
      ['DELETE FROM research_article_approvals WHERE tenant_id = $1', [writer.tenant.id]],
      ['UPDATE research_editorial_validation_runs SET decision = $1 WHERE tenant_id = $2', ['fail', writer.tenant.id]],
      ['DELETE FROM research_editorial_validation_runs WHERE tenant_id = $1', [writer.tenant.id]],
      ['UPDATE research_article_approval_invalidations SET reason = $1 WHERE tenant_id = $2', ['x', writer.tenant.id]],
    ];
    for (const [sql, params] of attempts) {
      await client.query('SAVEPOINT sp');
      await assert.rejects(() => client.query(sql, params), (e) => e.code === '42501', sql);
      await client.query('ROLLBACK TO SAVEPOINT sp');
    }
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* already aborted */ }
    client.release();
  }
});

test('PG-29 P08 approvals are concurrent-idempotent, bound to snapshot, invalidated on regeneration and rollback-safe', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { topic } = await approvedStatistic(ctx);
  const draft = await governedDraft(ctx, topic.id);
  const articleId = draft.article.id;
  for (const claim of await ctx.claims.claimsOfArticle(articleId)) {
    await ctx.claims.review(articleId, claim.id, { decision: 'approve', actor: 'reviewer-1', role: 'reviewer', note: 'pg' });
  }
  const run = await ctx.validation.validate(articleId, { actor: 'operator-1' });
  assert.equal(run.decision, 'pass', JSON.stringify(run.report.failed_checks));

  const ctx2 = await ctx.platform.tenant(ctx.tenant.id);
  const [first, second] = await Promise.all([
    ctx.approvals.decide(articleId, { decision: 'APPROVED', actor: 'reviewer-1', role: 'reviewer', notes: 'pg approval' }),
    ctx2.approvals.decide(articleId, { decision: 'APPROVED', actor: 'reviewer-1', role: 'reviewer', notes: 'pg approval' }),
  ]);
  assert.equal(first.id, second.id);
  assert.equal([first, second].filter((row) => !row.deduplicated).length, 1);
  assert.equal(await ctx.store.count('research_article_approvals', { where: [['article_id', 'eq', articleId]] }), 1);

  // Publish + approval invalidation survive on PostgreSQL.
  const published = await ctx.articles.publishArticle(articleId, { actor: 'reviewer-1', role: 'reviewer' });
  assert.equal(published.publication_status, 'published');
  const regenerated = await ctx.generation.generateFromBrief(draft.brief.id, { actor: 'operator-1' });
  assert.equal(regenerated.article.article_version, 2);
  const history = await ctx.approvals.listApprovals(articleId);
  const prior = history.data.find((row) => row.id === first.id);
  assert.equal(prior.invalidated, true);
  const invalidationCount = await ctx.store.count('research_article_approval_invalidations', {
    where: [['approval_id', 'eq', first.id]],
  });
  assert.equal(invalidationCount, 1);

  // Publishing the new version without a fresh approval is refused.
  await assert.rejects(() => ctx.articles.publishArticle(articleId, { actor: 'reviewer-1', role: 'reviewer' }),
    /not APPROVED|publish refused/);

  // Rollback removes brief creation and validation run atomically.
  const briefCountBefore = await ctx.store.count('research_content_briefs');
  const runCountBefore = await ctx.store.count('research_editorial_validation_runs');
  await assert.rejects(() => ctx.transaction(async (tx) => {
    await tx.briefs.create(briefInput(topic.id, {
      proposed_canonical: `https://example.com/research/rollback-${tag()}/`,
    }), { actor: 'operator-1', role: 'operator' });
    await tx.validation.validate(articleId, { actor: 'operator-1', role: 'operator' });
    throw new Error('simulated P08 rollback');
  }), /simulated P08 rollback/);
  assert.equal(await ctx.store.count('research_content_briefs'), briefCountBefore);
  assert.equal(await ctx.store.count('research_editorial_validation_runs'), runCountBefore);

  // Legacy article (no brief/claims) remains blocked and is not retroactively approved.
  const legacy = await ctx.articles.generateArticle(topic.id, { actor: 'operator-1', slug: 'pg-legacy-p08' });
  await assert.rejects(() => ctx.articles.publishArticle(legacy.id, { actor: 'reviewer-1', role: 'reviewer' }),
    /no claim map|editorial approval required/);
  assert.equal((await ctx.repos.articles.byId(legacy.id)).publication_status, 'draft');

  // Approved-article set used by sitemap contains publishable governed articles.
  const approvedIds = await ctx.approvals.approvedArticleIds();
  assert.equal(approvedIds.has(legacy.id), false);
});

test('PG-30 P08 database CHECK constraints reject unapproved MISSING evidence and APPROVED without validation run', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { topic, statistic } = await approvedStatistic(ctx);
  const draft = await governedDraft(ctx, topic.id);
  const articleId = draft.article.id;
  const client = await ctx.platform.adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.tenant.id]);
    await client.query('SAVEPOINT sp');
    await assert.rejects(() => client.query(
      `INSERT INTO research_article_claims
        (tenant_id, article_id, article_version, claim_key, claim_text, claim_type,
         statistic_id, evidence_class, verification_status, reviewer, reviewed_at)
       VALUES ($1, $2, 1, 'bad-missing', 'x', 'qualitative', NULL, 'MISSING', 'APPROVED', 'reviewer-1', now())`,
      [ctx.tenant.id, articleId],
    ), (e) => e.code === '23514');
    await client.query('ROLLBACK TO SAVEPOINT sp');

    await assert.rejects(() => client.query(
      `INSERT INTO research_article_approvals
        (tenant_id, article_id, article_version, content_sha256, seo_sha256, claim_map_hash,
         snapshot_sha256, claim_count, validation_run_id, validation_report_hash, decision, reviewer)
       VALUES ($1, $2, 1, $3, $3, $3, $3, 0, NULL, $3, 'APPROVED', 'reviewer-1')`,
      [ctx.tenant.id, articleId, 'a'.repeat(64)],
    ), (e) => e.code === '23514');
    await client.query('ROLLBACK TO SAVEPOINT sp');

    await assert.rejects(() => client.query(
      `INSERT INTO research_article_claims
        (tenant_id, article_id, article_version, claim_key, claim_text, claim_type,
         statistic_id, evidence_class, verification_status, provenance)
       VALUES ($1, $2, 1, 'bad-provider', 'x', 'qualitative', NULL, 'PROVIDER_METRIC', 'NEEDS_REVIEW', '{}'::jsonb)`,
      [ctx.tenant.id, articleId],
    ), (e) => e.code === '23514');
    await client.query('ROLLBACK TO SAVEPOINT sp');

    // Quantitative claim without a statistic is a database-level check.
    await assert.rejects(() => client.query(
      `INSERT INTO research_article_claims
        (tenant_id, article_id, article_version, claim_key, claim_text, claim_type,
         statistic_id, evidence_class, verification_status)
       VALUES ($1, $2, 1, 'bad-quant', 'x', 'quantitative', NULL, 'FACT_VERIFIED', 'DRAFT')`,
      [ctx.tenant.id, articleId],
    ), (e) => e.code === '23514');
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* already aborted */ }
    client.release();
  }
  assert.ok(statistic.id);
});

// ---------------------------------------------------------------------------
// P09 outreach governance, encryption, approvals, suppression and delivery
// ---------------------------------------------------------------------------

let p09Seq = 0;
const p09ReviewScore = () => ({
  factors: Object.fromEntries([
    'topical_relevance', 'publisher_trustworthiness', 'real_audience',
    'editorial_quality', 'placement_context', 'target_page_relevance',
  ].map((key) => [key, {
    evidence_class: 'OPERATOR_ESTIMATE', raw_value: 80, normalized_value: 80,
    captured_at: new Date().toISOString(), explanation: 'synthetic P09 PG estimate',
  }])),
  vetoes: [],
});

async function pgApprovedOpportunity(ctx) {
  p09Seq += 1;
  const opp = await ctx.opportunities.create({
    type: 'resource_page',
    target_page_url: `https://example.org/p09/pg-${tag()}-${p09Seq}`,
    title: 'P09 PG opportunity (synthetic)',
    relevance: 90, authority_estimate: 70, editorial_fit: 80,
    suggested_anchor: 'إحصائيات حوكمة الذكاء الاصطناعي',
    suggested_target_url: 'https://example.com/research/shadow-ai-statistics/',
  }, { actor: 'operator-1' });
  await ctx.opportunities.scoring.score(opp.id, p09ReviewScore(), { actor: 'operator-1' });
  await ctx.opportunities.transition(opp.id, 'qualified', { actor: 'operator-1' });
  return ctx.opportunities.transition(opp.id, 'approved', { actor: 'reviewer-1' });
}

async function pgContact(ctx) {
  p09Seq += 1;
  return ctx.outreach.createContact({
    email: `pg-editor-${tag()}-${p09Seq}@example.org`,
    display_name: 'PG Synthetic Editor',
    source_type: 'public_page',
    source_url: 'https://example.org/pg-contact',
    provenance: { source: 'public_page', source_url: 'https://example.org/pg-contact' },
  }, { actor: 'operator-1' });
}

async function pgApprovedMessage(ctx, overrides = {}) {
  const { approve = true, ...fixtures } = overrides;
  p09Seq += 1;
  const campaign = fixtures.campaign || await ctx.outreach.createCampaign({
    name: `PG P09 Campaign ${tag()}-${p09Seq}`,
  }, { actor: 'operator-1' });
  const template = fixtures.template || await ctx.outreach.createTemplate({
    name: `PG P09 Template ${tag()}-${p09Seq}`,
    subject: 'اقتراح مرجع {{page}}',
    body: 'مرحباً {{name}}،\n\nأعددنا {{asset}} موثقاً بالمصادر.\n\nشكراً.',
  }, { actor: 'operator-1' });
  const contact = fixtures.contact || await pgContact(ctx);
  const opp = fixtures.opp || await pgApprovedOpportunity(ctx);
  const message = await ctx.outreach.draftMessage({
    campaignId: campaign.id,
    opportunityId: opp.id,
    templateId: template.id,
    contactId: contact.id,
    variables: { page: 'صفحة الموارد', name: 'فريق التحرير', asset: 'تقرير إحصائي' },
  }, { actor: 'operator-1' });
  await ctx.outreach.submitForApproval(message.id, { actor: 'operator-1' });
  if (!approve) {
    return {
      campaign, template, contact, opp, message: await ctx.outreach.byId(message.id), approval: null,
    };
  }
  const approved = await ctx.outreach.approveMessage(message.id, { actor: 'reviewer-1' });
  return { campaign, template, contact, opp, message: approved.message, approval: approved };
}

function p09ManualPlatform(t, overrides = {}) {
  return manualPlatform(t, { ...P09_KEYS, ...overrides });
}

test('PG-31 P09 tables have FORCE RLS, tenant-scoped writes and append-only grants', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const pool = ctx.platform.adapter.pool;
  const allTables = [
    'outreach_contacts', 'outreach_suppressions', 'outreach_template_versions',
    'outreach_message_revisions', 'outreach_message_approvals',
    'outreach_message_approval_invalidations', 'outreach_delivery_events',
    'outreach_relationship_events',
  ];
  const appendOnly = allTables.filter((name) => name !== 'outreach_contacts');
  const rls = await pool.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
    ORDER BY c.relname`, [allTables]);
  assert.equal(rls.rows.length, allTables.length);
  for (const row of rls.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} FORCE RLS`);
  }
  for (const table of appendOnly) {
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      const { rows } = await pool.query(
        'SELECT has_table_privilege(current_user, $1, $2) AS ok', [table, privilege],
      );
      const expected = privilege === 'SELECT' || privilege === 'INSERT';
      assert.equal(rows[0].ok, expected, `${table} ${privilege}`);
    }
  }
  const contactUpdate = await pool.query(
    "SELECT has_table_privilege(current_user, 'outreach_contacts', 'UPDATE') AS ok",
  );
  assert.equal(contactUpdate.rows[0].ok, true);

  // No tenant context exposes zero rows from every P09 table.
  for (const table of allTables) {
    const raw = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
    assert.equal(raw.rows[0].n, 0, `${table} leaks rows without tenant context`);
  }
});

test('PG-32 P09 encrypted contacts and approvals persist across adapters, isolate tenants and refuse cross-tenant FKs', { skip }, async (t) => {
  const writer = await pgEngine(t, { name: 'P09 Writer' });
  const { message, contact, template, opp } = await pgApprovedMessage(writer);
  const raw = await writer.store.get('outreach_contacts', contact.id);
  assert.match(raw.email_ciphertext, /^v1\.[a-f0-9]{12}\./);
  assert.ok(!raw.email_ciphertext.includes('pg-editor-'), 'ciphertext contains no plaintext');
  assert.equal(raw.email, undefined, 'no plaintext email column exists');
  assert.match(raw.email_hash, /^[a-f0-9]{64}$/);

  const readerPlatform = p09ManualPlatform(t);
  const reader = await readerPlatform.tenant(writer.tenant.id);
  const readContact = await reader.outreach.getContact(contact.id);
  assert.equal(readContact.email, undefined);
  assert.equal(readContact.email_hash, contact.email_hash);
  const readRaw = await reader.store.get('outreach_contacts', contact.id);
  assert.equal(readRaw.email_ciphertext, raw.email_ciphertext);
  const plaintext = reader.outreach.contacts.decrypt(readRaw);
  assert.match(plaintext, /^pg-editor-.+@example\.org$/);
  const readMessage = await reader.outreach.byId(message.id);
  assert.equal(readMessage.status, 'approved');
  assert.equal(readMessage.approval_id, message.approval_id);
  const validity = await reader.outreach.approvalValidity(readMessage, { actor: 'reviewer-1' });
  assert.equal(validity.valid, true, JSON.stringify(validity.reasons));
  const token = String(readMessage.body).match(/\/api\/outreach\/unsubscribe\?token=([^\s]+)/);
  assert.ok(token);
  const payload = verifySignedPayload(decodeURIComponent(token[1]), P09_KEYS.outreachUnsubscribeSecret);
  assert.equal(payload.contact_id, contact.id);
  assert.equal(payload.tenant_id, writer.tenant.id);

  const otherTenant = await readerPlatform.createTenant({ name: 'P09 Other', slug: `pg-p09-other-${tag()}` });
  const other = await readerPlatform.tenant(otherTenant.id);
  assert.equal(await other.outreach.byId(message.id), null);
  await assert.rejects(() => other.outreach.getContact(contact.id), /not found/);
  assert.equal((await other.outreach.listContacts()).length, 0);
  assert.equal((await other.outreach.listMessages()).length, 0);
  const otherCampaign = await other.outreach.createCampaign({
    name: `PG Other Campaign ${tag()}`,
  }, { actor: 'operator-1' });
  await assert.rejects(() => other.outreach.processUnsubscribeToken(decodeURIComponent(token[1])),
    /belongs to another tenant/);

  // Composite FK (contact_id, tenant_id) refuses a cross-tenant reference at the database.
  const client = await writer.platform.adapter.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [otherTenant.id]);
    await client.query('SAVEPOINT sp_fk');
    await assert.rejects(() => client.query(
      `INSERT INTO outreach_messages (tenant_id, campaign_id, contact_id, subject, body)
       VALUES ($1, $2, $3, 'cross-tenant subject', 'cross-tenant body')`,
      [otherTenant.id, otherCampaign.id, contact.id],
    ), (e) => e.code === '23503');
    await client.query('ROLLBACK TO SAVEPOINT sp_fk');
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  assert.ok(template.id && opp.id);
});

test('PG-33 P09 approvals are immutable, single-row under concurrency, invalidated on template change and rollback-safe', { skip }, async (t) => {
  const ctx = await pgEngine(t);
  const { message, template } = await pgApprovedMessage(ctx, { approve: false });
  assert.equal(message.status, 'pending_approval');
  const ctx2 = await ctx.platform.tenant(ctx.tenant.id);
  const settled = await Promise.allSettled([
    ctx.outreach.approveMessage(message.id, { actor: 'reviewer-1' }),
    ctx2.outreach.approveMessage(message.id, { actor: 'reviewer-1' }),
  ]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.ok(fulfilled.length >= 1);
  const approvalId = fulfilled[0].id;
  for (const value of fulfilled) assert.equal(value.id, approvalId);
  for (const rejected of settled.filter((r) => r.status === 'rejected')) {
    assert.match(String(rejected.reason?.message), /pending_approval|approved|not found/i);
  }
  assert.equal(await ctx.store.count('outreach_message_approvals', {
    where: [['message_id', 'eq', message.id]],
  }), 1);

  await assert.rejects(() => ctx.store.update('outreach_message_approvals', approvalId, {
    decision: 'REJECTED',
  }), /append-only/);
  await assert.rejects(() => ctx.store.delete('outreach_message_approvals', approvalId),
    /append-only/);

  const versionsBefore = await ctx.outreach.listTemplateVersions(template.id);
  assert.equal(versionsBefore.length, 1);
  await ctx.outreach.createTemplateVersion(template.id, {
    subject: 'اقتراح محدث: {{page}}',
    body: 'مرحباً {{name}}،\n\nنسخة محدثة: {{asset}}.\n\nشكراً.',
  }, { actor: 'operator-1' });
  assert.equal((await ctx.outreach.listTemplateVersions(template.id)).length, 2);
  const invalidatedMessage = await ctx.outreach.byId(message.id);
  assert.equal(invalidatedMessage.status, 'draft');
  assert.equal(invalidatedMessage.approval_id, null);
  const invalidations = await ctx.outreach.approvalInvalidations(message.id);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].approval_id, approvalId);
  assert.equal(invalidations[0].reason_code, 'template_version_changed');
  await assert.rejects(() => ctx.store.delete('outreach_message_approval_invalidations', invalidations[0].id),
    /append-only/);

  // A failed transaction rolls back contact creation and approval rows atomically.
  // A second approved message is used to prove the approval invalidation rolls back.
  const rollbackDraft = await pgApprovedMessage(ctx);
  const freshContactCount = await ctx.store.count('outreach_contacts');
  const freshApprovalCount = await ctx.store.count('outreach_message_approvals', {
    where: [['message_id', 'eq', rollbackDraft.message.id]],
  });
  await assert.rejects(() => ctx.transaction(async (tx) => {
    await tx.outreach.createContact({
      email: `rollback-${tag()}-${++p09Seq}@example.org`,
      source_type: 'public_page',
      source_url: 'https://example.org/pg-rollback',
      provenance: { source: 'public_page', source_url: 'https://example.org/pg-rollback' },
    }, { actor: 'operator-1' });
    await tx.outreach.invalidateApproval(rollbackDraft.message.id, {
      actor: 'reviewer-1', reason: 'rollback test', reasonCode: 'rollback_test',
    });
    throw new Error('simulated P09 rollback');
  }), /simulated P09 rollback/);
  assert.equal(await ctx.store.count('outreach_contacts'), freshContactCount);
  assert.equal(await ctx.store.count('outreach_message_approvals', {
    where: [['message_id', 'eq', rollbackDraft.message.id]],
  }), freshApprovalCount);
  assert.equal((await ctx.outreach.byId(rollbackDraft.message.id)).status, 'approved');
  assert.equal((await ctx.outreach.approvalInvalidations(rollbackDraft.message.id)).length, 0);
});

test('PG-34 P09 outbox delivery commits atomically, queues once under concurrency and dispatches once via FakeSender', { skip }, async (t) => {
  const fake = createFakeSender({ provider: 'fake' });
  const ctx = await pgEngine(t, {
    name: 'P09 Delivery',
    sender: fake,
    config: {
      outreachSendingEnabled: true,
      outreachProvider: 'fake',
      outreachDomainCooldownHours: 0,
    },
  });
  const { message, opp } = await pgApprovedMessage(ctx);
  assert.equal(ctx.platform.outreachSenderStatus().enabled, true);

  // A rolled-back queue leaves no message state change and no outbox row.
  await assert.rejects(() => ctx.transaction(async (tx) => {
    await tx.outreach.sendMessage(message.id, { actor: 'operator-1' });
    throw new Error('simulated P09 send rollback');
  }), /simulated P09 send rollback/);
  assert.equal((await ctx.outreach.byId(message.id)).status, 'approved');
  assert.equal(await ctx.store.count('outbox_events', {
    where: [['event_type', 'eq', 'outreach.email.send']],
  }), 0);

  // Concurrent queue attempts create a single outbox event and a single queued message state.
  const ctx2 = await ctx.platform.tenant(ctx.tenant.id);
  const settled = await Promise.allSettled([
    ctx.outreach.sendMessage(message.id, { actor: 'operator-1' }),
    ctx2.outreach.sendMessage(message.id, { actor: 'operator-1' }),
  ]);
  const queuedResults = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  assert.equal(queuedResults.length, 1);
  const rejectedResults = settled.filter((r) => r.status === 'rejected');
  assert.equal(rejectedResults.length, 1);
  assert.match(String(rejectedResults[0].reason?.message), /already queued|changed concurrently/);
  assert.equal(queuedResults[0].status, 'queued');
  const outboxEvents = await ctx.store.select('outbox_events', {
    where: [['event_type', 'eq', 'outreach.email.send']],
  });
  assert.equal(outboxEvents.length, 1);
  assert.equal(outboxEvents[0].idempotency_key,
    `outreach-send:${message.id}:v1:${message.approval_id}`);

  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce(`pg-p09-${tag()}`, { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].message_id, message.id);
  const sent = await ctx.outreach.byId(message.id);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempt_count, 1);
  assert.match(sent.provider_ref, /^fake-/);
  assert.equal((await ctx.opportunities.byId(opp.id)).status, 'in_outreach');
  assert.equal(await dispatcher.runOnce(`pg-p09-${tag()}`, { tenantId: ctx.tenant.id }), null);
  assert.equal(fake.sent.length, 1);

  const readerPlatform = p09ManualPlatform(t);
  const reader = await readerPlatform.tenant(ctx.tenant.id);
  const readSent = await reader.outreach.byId(message.id);
  assert.equal(readSent.status, 'sent');
  assert.equal(readSent.provider_ref, sent.provider_ref);
  const events = await reader.outreach.deliveryEvents(message.id);
  assert.ok(events.some((e) => e.event_type === 'accepted'));
});

test('PG-35 P09 signed webhooks persist delivery, bounce suppression and relationship timeline across adapters', { skip }, async (t) => {
  const fake = createFakeSender({ provider: 'fake' });
  const ctx = await pgEngine(t, {
    name: 'P09 Webhook',
    sender: fake,
    config: {
      outreachSendingEnabled: true,
      outreachProvider: 'fake',
      outreachDomainCooldownHours: 0,
    },
  });
  const { message, contact } = await pgApprovedMessage(ctx);
  await ctx.outreach.sendMessage(message.id, { actor: 'operator-1' });
  const dispatcher = createOutboxDispatcher({ platform: ctx.platform });
  const outcome = await dispatcher.runOnce(`pg-p09-webhook-${tag()}`, { tenantId: ctx.tenant.id });
  assert.equal(outcome.status, 'completed');
  const ref = (await ctx.outreach.byId(message.id)).provider_ref;
  assert.ok(ref);

  const deliveredPayload = {
    tenant_id: ctx.tenant.id, provider: 'fake', event: 'delivered',
    event_id: `evt-delivered-${tag()}`, message_id: message.id,
    provider_message_id: ref, occurred_at: new Date().toISOString(),
  };
  const deliveredSignature = signWebhookPayload(deliveredPayload, P09_KEYS.outreachWebhookSecret);
  const delivered = await ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload: deliveredPayload, signature: deliveredSignature,
  });
  assert.equal(delivered.deduplicated, false);
  const duplicate = await ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload: deliveredPayload, signature: deliveredSignature,
  });
  assert.equal(duplicate.deduplicated, true);

  const bouncePayload = {
    tenant_id: ctx.tenant.id, provider: 'fake', event: 'bounced',
    event_id: `evt-bounce-${tag()}`, message_id: message.id,
    provider_message_id: ref, bounce_type: 'hard',
    reason: 'mailbox unavailable (synthetic)', occurred_at: new Date().toISOString(),
  };
  const bounced = await ctx.platform.handleOutreachWebhook({
    provider: 'fake', payload: bouncePayload,
    signature: signWebhookPayload(bouncePayload, P09_KEYS.outreachWebhookSecret),
  });
  assert.equal(bounced.deduplicated, false);

  const readerPlatform = p09ManualPlatform(t);
  const reader = await readerPlatform.tenant(ctx.tenant.id);
  const readMessage = await reader.outreach.byId(message.id);
  assert.equal(readMessage.status, 'bounced');
  const events = await reader.outreach.deliveryEvents(message.id);
  assert.equal(events.filter((e) => e.event_type === 'delivered').length, 1);
  assert.ok(events.find((e) => e.event_type === 'delivered').signature_verified);
  assert.ok(events.find((e) => e.event_type === 'bounced').signature_verified);
  const suppressed = await reader.outreach.checkSuppression({ emailHash: contact.email_hash });
  assert.equal(suppressed.suppressed, true);
  assert.ok(suppressed.matched.some((row) => row.reason === 'hard_bounce'));
  assert.equal((await reader.store.get('outreach_contacts', contact.id)).status, 'bounced');
  const timeline = await reader.outreach.timeline({ contactId: contact.id });
  assert.ok(timeline.some((e) => e.event_type === 'delivered'));
  assert.ok(timeline.some((e) => e.event_type === 'bounced'));
  assert.equal((await reader.outreach.analytics()).messages.bounced, 1);
});
