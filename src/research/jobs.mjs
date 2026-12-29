// Job queue (spec §3H, P03-05): idempotency keys, lease locking, retry with
// exponential backoff, dead-letter after max attempts. Status vocabulary is
// aligned with migrations/0001_tenants_research.sql:
//   queued -> running -> done
//   running -> queued (retry) -> ... -> dead (max attempts / expired lease)
import { err } from '../core/errors.mjs';

export const JOB_TYPES = ['discover', 'ingest', 'extract', 'verify',
  'generate_article', 'monthly_refresh', 'source_revalidate', 'backlink_check'];

export const JOB_STATUSES = ['queued', 'running', 'done', 'dead'];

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

  function markDead(job, workerId, reason, errorMessage) {
    const updated = repos.jobs.update(job.id, {
      status: 'dead',
      locked_by: null,
      lease_expires_at: null,
      last_error: errorMessage ?? job.last_error ?? reason,
    });
    repos.log('job', job.id, 'dead_letter', workerId, 'dead', {
      attempts: job.attempts, reason,
    });
    return updated;
  }

  function claim(workerId) {
    const t = now();
    const candidates = repos.jobs.list()
      .filter((j) => {
        const leaseFree = !j.lease_expires_at || new Date(j.lease_expires_at) <= t;
        const runnable = (j.status === 'queued' || j.status === 'running')
          && new Date(j.run_after) <= t && leaseFree;
        return runnable;
      })
      .sort((a, b) => new Date(a.run_after) - new Date(b.run_after)
        || String(a.created_at).localeCompare(String(b.created_at)));
    for (const job of candidates) {
      if (job.attempts >= job.max_attempts) {
        // A running job whose lease expired after spending its last attempt,
        // or any exhausted queued row, goes straight to dead-letter.
        const reason = job.status === 'running'
          ? 'lease expired after max attempts'
          : 'max attempts reached';
        markDead(job, workerId, reason, job.last_error || reason);
        continue;
      }
      return repos.jobs.update(job.id, {
        status: 'running',
        locked_by: workerId,
        lease_expires_at: new Date(t.getTime() + config.jobLeaseMs).toISOString(),
        attempts: job.attempts + 1,
      });
    }
    return null;
  }

  function complete(jobId, workerId) {
    const job = repos.jobs.byId(jobId);
    if (!job) throw err.notFound('job');
    if (job.status !== 'running') throw err.conflict(`job in ${job.status} cannot be completed`);
    if (job.locked_by !== workerId) throw err.conflict('job lease held by another worker');
    return repos.jobs.update(jobId, { status: 'done', locked_by: null, lease_expires_at: null });
  }

  function fail(jobId, workerId, error) {
    const job = repos.jobs.byId(jobId);
    if (!job) throw err.notFound('job');
    if (job.locked_by !== workerId) throw err.conflict('job lease held by another worker');
    const dead = job.attempts >= job.max_attempts;
    const backoffMs = Math.min(2 ** job.attempts * 1000, 3600_000);
    const lastError = String(error?.message || error).slice(0, 500);
    if (dead) {
      return markDead(job, workerId, 'max_attempts_reached', lastError);
    }
    const updated = repos.jobs.update(jobId, {
      status: 'queued',
      locked_by: null,
      lease_expires_at: null,
      last_error: lastError,
      run_after: new Date(now().getTime() + backoffMs).toISOString(),
    });
    repos.log('job', jobId, 'retry_scheduled', workerId, 'queued',
      { attempts: job.attempts, error: lastError });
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
