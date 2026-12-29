// Job queue (spec §3H): idempotency keys, lease locking, retry with
// exponential backoff, concurrency-safe claim, dead-letter after max attempts.
import { err } from '../core/errors.mjs';

export const JOB_TYPES = ['discover', 'ingest', 'extract', 'verify',
  'generate_article', 'monthly_refresh', 'source_revalidate', 'backlink_check'];

export function createJobService({ repos, config, now = () => new Date() }) {
  function enqueue(jobType, payload, { idempotencyKey, runAfter = null, actor = 'system' } = {}) {
    if (!JOB_TYPES.includes(jobType)) throw err.validation(`unknown job_type ${jobType}`);
    if (!idempotencyKey) throw err.validation('idempotency_key is required');
    const existing = repos.jobs.byIdempotencyKey(idempotencyKey);
    if (existing) return { job: existing, deduplicated: true };
    const job = repos.jobs.create({
      job_type: jobType,
      payload,
      idempotency_key: idempotencyKey,
      max_attempts: config.jobMaxAttempts,
      run_after: (runAfter ? new Date(runAfter) : now()).toISOString(),
    });
    repos.log('job', job.id, 'enqueue', actor, 'ok', { job_type: jobType });
    return { job, deduplicated: false };
  }

  function claim(workerId) {
    const t = now();
    const candidates = repos.jobs.list()
      .filter((j) => (j.status === 'queued' || j.status === 'failed')
        && new Date(j.run_after) <= t
        && (!j.lease_expires_at || new Date(j.lease_expires_at) <= t))
      .sort((a, b) => a.run_after.localeCompare(b.run_after));
    if (!candidates.length) return null;
    const job = candidates[0];
    return repos.jobs.update(job.id, {
      status: 'running',
      locked_by: workerId,
      lease_expires_at: new Date(t.getTime() + config.jobLeaseMs).toISOString(),
      attempts: job.attempts + 1,
    });
  }

  function complete(jobId, workerId) {
    const job = repos.jobs.byId(jobId);
    if (!job) throw err.notFound('job');
    if (job.locked_by !== workerId) throw err.conflict('job lease held by another worker');
    return repos.jobs.update(jobId, { status: 'succeeded', locked_by: null, lease_expires_at: null });
  }

  function fail(jobId, workerId, error) {
    const job = repos.jobs.byId(jobId);
    if (!job) throw err.notFound('job');
    if (job.locked_by !== workerId) throw err.conflict('job lease held by another worker');
    const dead = job.attempts >= job.max_attempts;
    const backoffMs = Math.min(2 ** job.attempts * 1000, 3600_000);
    const updated = repos.jobs.update(jobId, {
      status: dead ? 'dead' : 'failed',
      locked_by: null,
      lease_expires_at: null,
      last_error: String(error?.message || error).slice(0, 500),
      run_after: new Date(now().getTime() + backoffMs).toISOString(),
    });
    repos.log('job', jobId, dead ? 'dead_letter' : 'retry_scheduled', workerId,
      dead ? 'dead' : 'failed', { attempts: job.attempts, error: updated.last_error });
    return updated;
  }

  async function runOnce(handlers, workerId = 'worker-1') {
    const job = claim(workerId);
    if (!job) return null;
    const handler = handlers[job.job_type];
    try {
      if (!handler) throw new Error(`no handler for ${job.job_type}`);
      const result = await handler(job.payload, job);
      complete(job.id, workerId);
      return { job: repos.jobs.byId(job.id), result };
    } catch (e) {
      return { job: fail(job.id, workerId, e), error: e };
    }
  }

  async function drain(handlers, { workerId = 'worker-1', maxJobs = 100 } = {}) {
    const results = [];
    for (let i = 0; i < maxJobs; i++) {
      const r = await runOnce(handlers, workerId);
      if (!r) break;
      results.push(r);
    }
    return results;
  }

  return { enqueue, claim, complete, fail, runOnce, drain };
}
