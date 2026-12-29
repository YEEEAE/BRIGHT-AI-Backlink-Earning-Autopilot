import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorker } from '../src/worker/worker.mjs';
import { testEngine } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('two workers cannot claim the same active job', async (t) => {
  const ctx = await testEngine({ config: { jobMaxAttempts: 3, jobLeaseMs: 100 } });
  t.after(() => ctx.platform.close());
  await ctx.jobs.enqueue('verify', { statistic_id: 'synthetic-1' }, { idempotencyKey: 'one-job' });
  const options = { platform: ctx.platform, concurrency: 1, pollMs: 1000, leaseMs: 100 };
  const a = createWorker({ ...options, workerId: 'worker-a' });
  const b = createWorker({ ...options, workerId: 'worker-b' });
  const claims = await Promise.all([a.claimNext(), b.claimNext()]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(new Set(claims.filter(Boolean).map((x) => x.job.id)).size, 1);
});

test('lease expiry permits reclaim and fences stale worker completion', async (t) => {
  const ctx = await testEngine({ config: { jobMaxAttempts: 3, jobLeaseMs: 25 } });
  t.after(() => ctx.platform.close());
  const { job } = await ctx.jobs.enqueue('verify', { statistic_id: 'synthetic-2' }, { idempotencyKey: 'lease-reclaim' });
  const first = await ctx.jobs.claim('worker-old', { leaseMs: 25 });
  await sleep(40);
  const second = await ctx.jobs.claim('worker-new', { leaseMs: 100 });
  assert.equal(second.id, job.id);
  assert.equal(second.attempts, 2);
  await assert.rejects(() => ctx.jobs.complete(job.id, 'worker-old', { attempt: first.attempts }), /lease/);
  assert.equal((await ctx.repos.jobs.byId(job.id)).locked_by, 'worker-new');
});

test('lost lease rolls back handler writes', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  const { job } = await ctx.jobs.enqueue('verify', { statistic_id: 'synthetic-4' }, { idempotencyKey: 'lost-lease-rollback' });
  const claimed = await ctx.jobs.claim('rollback-worker', { leaseMs: 10_000 });
  const transaction = ctx.transaction.bind(ctx);
  ctx.transaction = (fn) => transaction((txCtx) => {
    txCtx.jobs.complete = async () => { throw new Error('job lease is no longer owned by this worker'); };
    return fn(txCtx);
  });
  const worker = createWorker({
    platform: ctx.platform, workerId: 'rollback-worker', leaseMs: 10_000,
    handlers: {
      verify: async (_payload, _job, txCtx) => txCtx.store.insert('research_topics', {
        title: 'must roll back', slug: 'must-roll-back', description: '', language: 'en',
      }),
    },
  });
  const result = await worker.processJob(ctx, claimed);
  assert.equal(result.status, 'lease_lost');
  assert.equal((await ctx.store.select('research_topics', { where: [['slug', 'eq', 'must-roll-back']] })).length, 0);
  assert.equal((await ctx.repos.jobs.byId(job.id)).status, 'running');
});

test('worker stops its idle polling loop cleanly', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  const worker = createWorker({ platform: ctx.platform, workerId: 'shutdown-worker', pollMs: 5000, heartbeatMs: 60_000 });
  const running = worker.start();
  await sleep(5);
  const stopped = await worker.stop({ timeoutMs: 500 });
  await running;
  assert.deepEqual(stopped, { stopped: true, timeout: false });
  assert.equal(worker.state().running, false);
});

test('monthly_refresh does not mark work complete or enqueue another monthly batch', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  const { job } = await ctx.jobs.enqueue('monthly_refresh', {
    schema_version: 1, article_id: 'synthetic-article', period: '2027-01',
  }, { idempotencyKey: 'monthly-refresh-disabled' });
  const result = await ctx.jobs.runOnce(ctx.jobHandlers, 'monthly-refresh-worker');
  assert.equal(result.job.id, job.id);
  assert.equal(result.job.status, 'dead');
  assert.match(result.job.last_error, /not implemented for article synthetic-article/);
  assert.equal((await ctx.repos.jobs.list()).length, 1);
});
