// P03-05: job status vocabulary must match migrations, retry/lease/dead-letter
// lifecycle must be deterministic, and SQL constraints stay aligned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { scopedStore } from '../src/core/store.mjs';
import { createMemoryAdapter } from '../src/core/db/memory-adapter.mjs';
import { createRepositories } from '../src/research/repositories.mjs';
import { createJobService, JOB_STATUSES } from '../src/research/jobs.mjs';

async function makeJobs(configOverrides = {}) {
  let clock = new Date('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clock);
  const adapter = createMemoryAdapter({ now });
  const tenant = await adapter.insert('tenants', { name: 'Test Tenant', slug: 'test-tenant' });
  const store = scopedStore(adapter, tenant.id);
  const repos = createRepositories(store);
  const jobs = createJobService({
    repos,
    config: { jobMaxAttempts: 3, jobLeaseMs: 1000, ...configOverrides },
    now,
  });
  return {
    adapter,
    store,
    repos,
    jobs,
    now,
    advance(ms) { clock = new Date(clock.getTime() + ms); },
    setClock(iso) { clock = new Date(iso); },
  };
}

test('job status enum matches migrations CHECK constraint', () => {
  const dir = new URL('../migrations/', import.meta.url);
  const sql = readdirSync(dir).sort()
    .map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  const m = sql.match(/status text NOT NULL DEFAULT 'queued' CHECK \(status IN \(([^)]+)\)\)/);
  assert.ok(m, 'research_jobs status CHECK constraint must exist');
  const dbStatuses = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  assert.deepEqual(dbStatuses, JOB_STATUSES);
  assert.deepEqual(JOB_STATUSES, ['queued', 'running', 'done', 'dead']);
});

test('job lifecycle: queued -> running -> done, with idempotent enqueue', async () => {
  const { jobs, repos } = await makeJobs();
  const a = await jobs.enqueue('verify', { statistic_id: 's1' }, { idempotencyKey: 'idem-1' });
  const b = await jobs.enqueue('verify', { statistic_id: 's1' }, { idempotencyKey: 'idem-1' });
  assert.equal(a.job.id, b.job.id);
  assert.equal(b.deduplicated, true);
  assert.equal(a.job.status, 'queued');

  const result = await jobs.runOnce({ verify: async () => 'ok' }, 'worker-1');
  assert.equal(result.job.status, 'done');
  assert.equal(result.result, 'ok');
  assert.equal((await repos.jobs.byId(a.job.id)).status, 'done');
  assert.equal((await repos.jobs.byId(a.job.id)).locked_by, null);
});

test('retry uses backoff and lands in dead-letter after max attempts', async () => {
  const { jobs, repos, setClock, now } = await makeJobs({ jobMaxAttempts: 2 });
  const { job } = await jobs.enqueue('verify', {}, { idempotencyKey: 'fail-key' });
  const handlers = { verify: async () => { throw new Error('boom'); } };

  const first = await jobs.runOnce(handlers, 'w1');
  assert.equal(first.job.status, 'queued');
  assert.equal(first.job.attempts, 1);
  assert.ok(Date.parse(first.job.run_after) > now().getTime(), 'retry waits for backoff');
  assert.match(first.job.last_error, /boom/);

  // Backoff has not elapsed yet: nothing is claimable.
  assert.equal(await jobs.runOnce(handlers, 'w1'), null);

  setClock(first.job.run_after);
  const second = await jobs.runOnce(handlers, 'w1');
  assert.equal(second.job.status, 'dead');
  assert.equal(second.job.attempts, 2);
  assert.equal((await repos.jobs.byId(job.id)).status, 'dead');

  setClock(new Date(Date.parse(second.job.run_after) + 60_000).toISOString());
  assert.equal(await jobs.runOnce(handlers, 'w1'), null);
  assert.equal((await repos.jobs.byId(job.id)).status, 'dead');
});

test('expired lease is reclaimable; stale worker cannot complete', async () => {
  const { jobs, repos, advance } = await makeJobs({ jobMaxAttempts: 3, jobLeaseMs: 1000 });
  const { job } = await jobs.enqueue('verify', {}, { idempotencyKey: 'lease-key' });

  const claimed = await jobs.claim('w1');
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.locked_by, 'w1');
  assert.equal(await jobs.claim('w2'), null, 'active lease blocks other workers');

  advance(1500);
  const reclaimed = await jobs.claim('w2');
  assert.equal(reclaimed.status, 'running');
  assert.equal(reclaimed.attempts, 2);
  assert.equal(reclaimed.locked_by, 'w2');

  await assert.rejects(() => jobs.complete(job.id, 'w1'), /another worker/);
  const done = await jobs.complete(job.id, 'w2');
  assert.equal(done.status, 'done');
  assert.equal((await repos.jobs.byId(job.id)).status, 'done');
});

test('expired lease on the final attempt goes to dead-letter, not infinite retry', async () => {
  const { jobs, repos, advance } = await makeJobs({ jobMaxAttempts: 1, jobLeaseMs: 1000 });
  const { job } = await jobs.enqueue('verify', {}, { idempotencyKey: 'lease-dead' });
  const claimed = await jobs.claim('w1');
  assert.equal(claimed.attempts, 1);
  advance(2000);
  assert.equal(await jobs.claim('w2'), null);
  const dead = await repos.jobs.byId(job.id);
  assert.equal(dead.status, 'dead');
  assert.match(dead.last_error, /lease expired after max attempts/i);
  assert.equal(dead.locked_by, null);
});
