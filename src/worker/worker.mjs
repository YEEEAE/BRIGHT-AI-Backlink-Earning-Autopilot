// Independent background worker (P05-01/P05-03/P05-04). Claims jobs across
// active tenants with FOR UPDATE SKIP LOCKED (PostgreSQL) / serialized claim
// (memory test adapter), executes each handler inside a tenant-scoped
// transaction, renews the lease while running, and completes with fencing on
// (worker, attempt, lease). A stale worker can never commit a completion or
// hand back a failure for a job another worker has reclaimed.
//
// Delivery is at-least-once: a crash after an external side effect and before
// the commit re-runs the job; handlers must be idempotent, and external
// integrations receive a stable idempotency key from the outbox event.
import { createHeartbeat } from './heartbeat.mjs';
import { classifyJobError, PermanentJobError } from '../core/job-errors.mjs';

export function createWorker({
  platform,
  workerId,
  logger = null,
  concurrency = 2,
  pollMs = 1000,
  leaseMs = 60_000,
  heartbeatMs = 10_000,
  shutdownTimeoutMs = 15_000,
  criticalErrorThreshold = 5,
  handlers = null,
  now = () => new Date(),
} = {}) {
  if (!platform) throw new Error('worker requires a platform');
  if (!workerId) throw new Error('worker requires a workerId');

  const c = Math.max(1, Number(concurrency) || 1);
  const heartbeat = createHeartbeat({
    adapter: platform.adapter, workerId, service: 'worker', now,
  });

  let started = false;
  let startPromise = null;
  let stopRequested = false;
  let hbTimer = null;
  let tenantCursor = 0;

  let processedCount = 0;
  let consecutiveErrors = 0;
  let critical = false;
  let lastErrorCode = null;
  let lastErrorAt = null;
  const activeJobs = new Set();
  const sleepers = new Set();

  function sleep(ms) {
    return new Promise((resolve) => {
      const entry = { timer: null, resolve: null };
      entry.resolve = () => {
        if (entry.timer) clearTimeout(entry.timer);
        sleepers.delete(entry);
        resolve();
      };
      entry.timer = setTimeout(entry.resolve, ms);
      sleepers.add(entry);
    });
  }

  function wakeSleepers() {
    for (const entry of [...sleepers]) entry.resolve();
  }

  function log(level, event, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](event, fields);
  }

  function noteJobFailure(code) {
    lastErrorCode = code || 'JOB_FAILED';
    lastErrorAt = now().toISOString();
  }

  function noteSystemError(error) {
    const classified = classifyJobError(error);
    lastErrorCode = classified.code || 'WORKER_ERROR';
    lastErrorAt = now().toISOString();
    consecutiveErrors += 1;
    if (consecutiveErrors >= criticalErrorThreshold) critical = true;
  }

  function resetErrors() {
    consecutiveErrors = 0;
    critical = false;
  }

  async function beat() {
    try {
      await heartbeat.beat({
        processedCount, consecutiveErrors, lastErrorCode, lastErrorAt,
      });
    } catch (e) {
      noteSystemError(e);
      log('error', 'worker_heartbeat_failed', { error_code: lastErrorCode });
    }
  }

  function isLeaseLostError(error) {
    if (error?.code === 'LEASE_LOST') return true;
    const msg = String(error?.message || '');
    return /lease/i.test(msg)
      && /another worker|stale|expired|no longer owned/i.test(msg);
  }

  async function claimNext() {
    const all = await platform.listTenants();
    const tenants = all.filter((t) => t.status === 'active');
    if (!tenants.length) return null;
    const offset = tenantCursor % tenants.length;
    tenantCursor += 1;
    const ordered = [...tenants.slice(offset), ...tenants.slice(0, offset)];
    for (const tenant of ordered) {
      if (stopRequested) return null;
      const tenantCtx = await platform.tenant(tenant.id);
      const job = await tenantCtx.jobs.claim(workerId, { leaseMs });
      if (job) return { tenantCtx, job };
    }
    return null;
  }

  async function processJob(tenantCtx, job) {
    const attempt = job.attempts;
    const startedAt = Date.now();
    activeJobs.add(job.id);
    let leaseLost = false;
    const renewEveryMs = Math.max(25, Math.floor(leaseMs / 3));
    const renewTimer = setInterval(async () => {
      try {
        await tenantCtx.jobs.renew(job.id, workerId, { attempt, leaseMs });
      } catch {
        leaseLost = true;
        log('warn', 'job_lease_lost', {
          tenant_id: job.tenant_id, job_id: job.id, job_type: job.job_type,
          attempt, outcome: 'lease_lost', error_code: 'LEASE_LOST',
        });
      }
    }, renewEveryMs);
    try {
      // Handler writes and the lease-conditioned completion commit atomically:
      // if the lease expired/was reclaimed, complete() refuses and the whole
      // transaction rolls back (no orphaned handler writes).
      const result = await tenantCtx.transaction(async (txCtx) => {
        const handler = handlers?.[job.job_type] || txCtx.jobHandlers?.[job.job_type];
        if (typeof handler !== 'function') {
          throw new PermanentJobError(`no handler for job_type ${job.job_type}`, {
            code: 'UNKNOWN_JOB_TYPE',
          });
        }
        const out = await handler(job.payload, job, txCtx);
        await txCtx.jobs.complete(job.id, workerId, { attempt });
        return out;
      });
      processedCount += 1;
      resetErrors();
      log('info', 'job_completed', {
        tenant_id: job.tenant_id, job_id: job.id, job_type: job.job_type,
        attempt, duration_ms: Date.now() - startedAt, outcome: 'done',
      });
      return { status: 'done', job_id: job.id, result };
    } catch (e) {
      if (leaseLost || isLeaseLostError(e)) {
        log('warn', 'job_lease_lost', {
          tenant_id: job.tenant_id, job_id: job.id, job_type: job.job_type,
          attempt, duration_ms: Date.now() - startedAt,
          outcome: 'lease_lost', error_code: 'LEASE_LOST',
        });
        return { status: 'lease_lost', job_id: job.id };
      }
      const classified = classifyJobError(e);
      try {
        const updated = await tenantCtx.jobs.fail(job.id, workerId, e, { attempt });
        const outcome = updated.status === 'dead' ? 'dead' : 'retry';
        noteJobFailure(classified.code);
        log('warn', 'job_failed', {
          tenant_id: job.tenant_id, job_id: job.id, job_type: job.job_type,
          attempt, duration_ms: Date.now() - startedAt, outcome,
          error_code: classified.code,
        });
        return { status: updated.status, job_id: job.id, error_code: classified.code };
      } catch (failError) {
        if (isLeaseLostError(failError)) {
          log('warn', 'job_lease_lost', {
            tenant_id: job.tenant_id, job_id: job.id, job_type: job.job_type,
            attempt, duration_ms: Date.now() - startedAt,
            outcome: 'lease_lost', error_code: 'LEASE_LOST',
          });
          return { status: 'lease_lost', job_id: job.id };
        }
        throw failError;
      }
    } finally {
      clearInterval(renewTimer);
      activeJobs.delete(job.id);
    }
  }

  async function slotLoop() {
    while (!stopRequested) {
      let claimed = null;
      try {
        claimed = await claimNext();
      } catch (e) {
        noteSystemError(e);
        log('error', 'worker_claim_failed', { error_code: lastErrorCode });
        await sleep(pollMs);
        continue;
      }
      if (!claimed) {
        resetErrors();
        await sleep(pollMs);
        continue;
      }
      try {
        await processJob(claimed.tenantCtx, claimed.job);
        resetErrors();
      } catch (e) {
        noteSystemError(e);
        log('error', 'worker_job_unhandled_error', { error_code: lastErrorCode });
      }
    }
  }

  async function start() {
    if (started) return startPromise;
    started = true;
    stopRequested = false;
    try {
      await heartbeat.register();
    } catch (e) {
      noteSystemError(e);
      log('error', 'worker_register_failed', { error_code: lastErrorCode });
    }
    hbTimer = setInterval(() => { beat(); }, heartbeatMs);
    const loops = Array.from({ length: c }, () => slotLoop());
    startPromise = Promise.all(loops).then(async () => {
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
      await heartbeat.markStopped({
        processedCount, consecutiveErrors, lastErrorCode, lastErrorAt,
      });
    });
    return startPromise;
  }

  async function stop({ timeoutMs = shutdownTimeoutMs } = {}) {
    stopRequested = true;
    wakeSleepers();
    if (!startPromise) return { stopped: true, timeout: false };
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      if (timer.unref) timer.unref();
    });
    const outcome = await Promise.race([
      startPromise.then(() => 'stopped', () => 'stopped'),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    return { stopped: outcome === 'stopped', timeout: outcome === 'timeout' };
  }

  function state() {
    return {
      worker_id: workerId,
      running: started && !stopRequested,
      concurrency: c,
      processed_count: processedCount,
      consecutive_errors: consecutiveErrors,
      critical,
      last_error_code: lastErrorCode,
      last_error_at: lastErrorAt,
      in_flight: activeJobs.size,
    };
  }

  return { workerId, heartbeat, start, stop, state, processJob, claimNext };
}
