import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler, sourceRevalidateKey, utcDayBucket, utcDayOfMonth, utcPeriodKey } from '../src/worker/scheduler.mjs';
import { seedTopicAndSource, testEngine } from './helpers.mjs';

test('UTC period helpers handle month/year boundaries without local timezone drift', () => {
  assert.equal(utcPeriodKey(new Date('2026-12-31T23:59:59.999Z')), '2026-12');
  assert.equal(utcPeriodKey(new Date('2027-01-01T00:00:00.000Z')), '2027-01');
  assert.equal(utcDayOfMonth(new Date('2027-01-01T00:00:00.000Z')), 1);
  assert.equal(sourceRevalidateKey('source-1', new Date('2027-01-01T00:00:00Z'), 30),
    sourceRevalidateKey('source-1', new Date('2027-01-01T00:00:00Z'), 30));
  assert.match(utcDayBucket(new Date('2027-01-01T00:00:00Z'), 30).bucketStart, /^\d{4}-\d{2}-\d{2}$/);
});

test('independent schedulers deduplicate source work and skip inactive tenants, including after restart', async (t) => {
  const ctx = await testEngine();
  t.after(() => ctx.platform.close());
  const { source } = await seedTopicAndSource(ctx);
  const inactive = await ctx.platform.createTenant({ name: 'Inactive synthetic tenant', slug: 'inactive-scheduler-test' });
  await ctx.platform.adapter.update('tenants', inactive.id, { status: 'suspended' });
  const now = () => new Date('2027-01-01T00:00:00.000Z');
  const a = createScheduler({ platform: ctx.platform, schedulerId: 'scheduler-a', now });
  const b = createScheduler({ platform: ctx.platform, schedulerId: 'scheduler-b', now });
  const summaries = await Promise.all([a.runOnce(), b.runOnce()]);
  assert.equal(summaries.reduce((n, row) => n + row.enqueued, 0), 1);
  assert.equal(summaries.reduce((n, row) => n + row.deduplicated, 0), 1);
  assert.equal((await a.runOnce()).enqueued, 0, 'restart in the same period does not duplicate work');
  const jobs = await ctx.repos.jobs.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].job_type, 'source_revalidate');
  assert.equal(jobs[0].payload.source_id, source.id);
  assert.ok(!jobs.some((row) => row.tenant_id === inactive.id));
  assert.ok(!jobs.some((row) => row.job_type === 'monthly_refresh'));
});
