// Job queue (spec §3H, P03-05; atomic claiming P05-02): idempotency keys with
// atomic INSERT ... ON CONFLICT, atomic lease claiming with FOR UPDATE SKIP
// LOCKED on PostgreSQL, fencing via the attempt counter, lease renewal,
// exponential backoff with jitter, and dead-letter after max attempts.
// Status vocabulary is aligned with migrations/0001_tenants_research.sql:
//   queued -> running -> done
//   running -> queued (retry) -> ... -> dead (max attempts / expired lease)
import { err } from '../core/errors.mjs';
import { stableStringify } from '../core/outbox.mjs';
import { computeBackoffMs } from '../core/retry-policy.mjs';
import { classifyJobError } from '../core/job-errors.mjs';

export const JOB_TYPES = ['discover', 'ingest', 'extract', 'verify',
  'generate_article', 'monthly_refresh', 'source_revalidate', 'backlink_check',
  'trusted_source_revalidate', 'analytics_import', 'candidate_normalize', 'provider_query'];

export const JOB_STATUSES = ['queued', 'running', 'done', 'dead'];

export function createJobService({ repos, config, now = () => new Date() }) {
  const store = repos.store;
  const retryOptions = {
    baseMs: config.jobRetryBaseMs ?? 1000,
    maxMs: config.jobRetryMaxMs ?? 3_600_000,
    jitter: config.jobRetryJitter ?? 0.2,
  };
  const runAtomic = (fn) => {
    if (store.inTransaction) return fn(store);
    return store.transaction((tx) => fn(tx));
  };

  async function enqueue(jobType, payload, { idempotencyKey, runAfter = null, actor = 'system' } = {}) {
    if (!JOB_TYPES.includes(jobType)) throw err.validation(`unknown job_type ${jobType}`);
    if (!idempotencyKey) throw err.validation('idempotency_key is required');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw err.validation('job payload must be a JSON object');
    }
    const normalizedPayload = JSON.parse(JSON.stringify(payload));
    const runAfterIso = (runAfter ? new Date(runAfter) : now()).toISOString();
    return runAtomic(async (tx) => {
      const { row: job, inserted } = await tx.insertIfAbsent('research_jobs', {
        job_type: jobType,
        payload: normalizedPayload,
        idempotency_key: idempotencyKey,
        max_attempts: config.jobMaxAttempts,
        run_after: runAfterIso,
        status: 'queued',
        attempts: 0,
        locked_by: null,
        lease_expires_at: null,
        last_error: null,
        started_at: null,
        finished_at: null,
        last_error_code: null,
      }, ['tenant_id', 'idempotency_key']);
      if (!inserted) {
        const sameType = job.job_type === jobType;
        const samePayload = stableStringify(job.payload || {}) === stableStringify(normalizedPayload);
        if (!sameType || !samePayload) {
          throw err.conflict('job idempotency key was already used with a different type or payload');
        }
        return { job, deduplicated: true };
      }
      await tx.insert('research_verification_logs', {
        entity_type: 'job', entity_id: String(job.id), action: 'enqueue',
        actor, result: 'ok', details: { job_type: jobType },
      });
      return { job, deduplicated: false };
    });
  }

  async function markExhaustedDead(tx, workerId) {
    const tIso = now().toISOString();
    // Expired lease after the final attempt is dead-lettered, never retried
    // forever. updateWhere is atomic and returns only rows this call changed.
    const rows = await tx.updateWhere('research_jobs', [
      ['status', 'eq', 'running'],
      ['lease_expires_at', 'lte', tIso],
      ['attempts', 'gteColumn', 'max_attempts'],
    ], {
      status: 'dead',
      locked_by: null,
      lease_expires_at: null,
      last_error: 'lease expired after max attempts',
      last_error_code: 'LEASE_EXPIRED_MAX_ATTEMPTS',
      finished_at: tIso,
    });
    for (const row of rows) {
      await tx.insert('research_verification_logs', {
        entity_type: 'job', entity_id: String(row.id), action: 'dead_letter',
        actor: workerId, result: 'dead',
        details: { attempts: row.attempts, reason: 'lease expired after max attempts' },
      });
    }
    return rows;
  }

  async function claim(workerId, { leaseMs = config.jobLeaseMs } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      await markExhaustedDead(tx, workerId);
      const t = now();
      const nowIso = t.toISOString();
      const job = await tx.claimOne('research_jobs', {
        where: [
          ['status', 'in', ['queued', 'running']],
          ['run_after', 'lte', nowIso],
          ['attempts', 'ltColumn', 'max_attempts'],
          { any: [['lease_expires_at', 'isNull'], ['lease_expires_at', 'lte', nowIso]] },
        ],
        orderBy: [['run_after', 'asc'], ['created_at', 'asc']],
        set: {
          status: 'running',
          locked_by: workerId,
          lease_expires_at: new Date(t.getTime() + leaseMs).toISOString(),
          started_at: nowIso,
        },
        increment: { attempts: 1 },
      });
      if (!job) return null;
      await tx.insert('research_verification_logs', {
        entity_type: 'job', entity_id: String(job.id), action: 'claimed',
        actor: workerId, result: 'running', details: { attempts: job.attempts },
      });
      return job;
    });
  }

  function leaseWhere(jobId, workerId, attempt, nowIso) {
    const where = [
      ['id', 'eq', jobId],
      ['status', 'eq', 'running'],
      ['locked_by', 'eq', workerId],
      ['lease_expires_at', 'gt', nowIso],
    ];
    if (attempt !== undefined && attempt !== null) where.push(['attempts', 'eq', attempt]);
    return where;
  }

  async function complete(jobId, workerId, { attempt = null } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const rows = await tx.updateWhere('research_jobs',
        leaseWhere(jobId, workerId, attempt, t.toISOString()), {
          status: 'done',
          locked_by: null,
          lease_expires_at: null,
          finished_at: t.toISOString(),
        });
      if (!rows.length) {
        const existing = await tx.get('research_jobs', jobId);
        if (!existing) throw err.notFound('job');
        throw err.conflict(`job lease held by another worker or expired (job in ${existing.status})`);
      }
      const updated = rows[0];
      await tx.insert('research_verification_logs', {
        entity_type: 'job', entity_id: String(updated.id), action: 'complete',
        actor: workerId, result: 'done', details: { attempts: updated.attempts },
      });
      return updated;
    });
  }

  async function renew(jobId, workerId, { attempt = null, leaseMs = config.jobLeaseMs } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const rows = await tx.updateWhere('research_jobs',
        leaseWhere(jobId, workerId, attempt, t.toISOString()), {
          lease_expires_at: new Date(t.getTime() + leaseMs).toISOString(),
        });
      if (!rows.length) {
        const existing = await tx.get('research_jobs', jobId);
        if (!existing) throw err.notFound('job');
        throw err.conflict('job lease is no longer owned by this worker');
      }
      return rows[0];
    });
  }

  async function fail(jobId, workerId, error, {
    attempt = null, retryable = null, errorCode = null,
  } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const tIso = t.toISOString();
      const job = await tx.get('research_jobs', jobId);
      if (!job) throw err.notFound('job');
      const classified = classifyJobError(error);
      const canRetry = retryable === null ? classified.retryable : retryable;
      const dead = !canRetry || job.attempts >= job.max_attempts;
      const lastError = String(error?.message || error || 'unknown error').slice(0, 500);
      const code = errorCode || classified.code || (canRetry ? 'RETRYABLE' : 'PERMANENT');
      const rows = await tx.updateWhere('research_jobs',
        leaseWhere(jobId, workerId, attempt, tIso),
        dead
          ? {
            status: 'dead',
            locked_by: null,
            lease_expires_at: null,
            last_error: lastError,
            last_error_code: code,
            finished_at: tIso,
          }
          : {
            status: 'queued',
            locked_by: null,
            lease_expires_at: null,
            last_error: lastError,
            last_error_code: code,
            run_after: new Date(t.getTime() + computeBackoffMs(job.attempts, retryOptions)).toISOString(),
          });
      if (!rows.length) {
        throw err.conflict('job lease held by another worker or expired');
      }
      const updated = rows[0];
      await tx.insert('research_verification_logs', {
        entity_type: 'job', entity_id: String(jobId),
        action: dead ? 'dead_letter' : 'retry_scheduled',
        actor: workerId, result: dead ? 'dead' : 'queued',
        details: {
          attempts: job.attempts, error: lastError, error_code: code,
          ...(dead ? { reason: canRetry ? 'max_attempts_reached' : 'non_retryable' } : {}),
        },
      });
      return updated;
    });
  }

  async function runOnce(handlers, workerId = 'worker-1') {
    const job = await claim(workerId);
    if (!job) return null;
    const handler = handlers[job.job_type];
    try {
      if (!handler) {
        throw new (class extends Error {
          constructor() { super(`no handler for ${job.job_type}`); this.code = 'UNKNOWN_JOB_TYPE'; }
        })();
      }
      const result = await handler(job.payload, job);
      await complete(job.id, workerId, { attempt: job.attempts });
      return { job: await repos.jobs.byId(job.id), result };
    } catch (e) {
      const failed = await fail(job.id, workerId, e, { attempt: job.attempts });
      return { job: failed, error: e };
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

  return { enqueue, claim, renew, complete, fail, runOnce, drain };
}
