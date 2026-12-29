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
import {
  testEngine, seedTopicAndSource, approvedStatistic, fakeFetch, SOURCE_TEXT,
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

async function pgEngine(t, { poolMax = 4, slug, name = 'PG Tenant' } = {}) {
  const s = slug || `pg-${tag()}`;
  const ctx = await testEngine({
    name, slug: s,
    config: { databaseUrl: PG_URL, dbPoolMax: poolMax },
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
  const article = await ctx.articles.generateArticle(topic.id, { actor: 'op' });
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
    await tx.articles.publishArticle(article.id, { actor: 'reviewer-1' });
    await tx.outbox.enqueue(publishEvent);
    throw new Error('simulated outbox failure');
  }), /simulated outbox failure/);
  assert.equal((await ctx.repos.articles.byId(article.id)).publication_status, 'draft');
  assert.equal((await ctx.outbox.list()).length, 0);

  const committed = await ctx.transaction(async (tx) => {
    const published = await tx.articles.publishArticle(article.id, { actor: 'reviewer-1' });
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
