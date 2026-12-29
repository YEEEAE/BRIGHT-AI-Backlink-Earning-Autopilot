// Periodic scheduler (P05-02/P05-05). Runs in UTC, selects only active
// tenants, and enqueues jobs with deterministic per-period idempotency keys.
// Duplicate prevention does NOT depend on a single leader: every enqueue is an
// atomic INSERT ... ON CONFLICT DO NOTHING, so two schedulers racing (or a
// scheduler restarting mid-period) converge to one job per (tenant, period).
import { createHeartbeat } from './heartbeat.mjs';
import { classifyJobError } from '../core/job-errors.mjs';

export function utcPeriodKey(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function utcDayOfMonth(date = new Date()) {
  return date.getUTCDate();
}

// UTC day bucket for source revalidation cadence. Deterministic across
// schedulers/timezones for the same instant.
export function utcDayBucket(date = new Date(), intervalDays = 30) {
  const days = Math.max(1, Number(intervalDays) || 1);
  const dayIndex = Math.floor(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86_400_000,
  );
  const bucket = Math.floor(dayIndex / days);
  const bucketStart = new Date(bucket * days * 86_400_000).toISOString().slice(0, 10);
  return { bucket, bucketStart };
}

export function sourceRevalidateKey(sourceId, date, intervalDays) {
  const { bucketStart } = utcDayBucket(date, intervalDays);
  return `source_revalidate:${sourceId}:${bucketStart}`;
}

export function createScheduler({
  platform,
  schedulerId,
  logger = null,
  intervalMs = 60_000,
  heartbeatMs = 10_000,
  monthlyDay = 1,
  sourceRevalidateDays = 30,
  shutdownTimeoutMs = 15_000,
  criticalErrorThreshold = 5,
  now = () => new Date(),
} = {}) {
  if (!platform) throw new Error('scheduler requires a platform');
  if (!schedulerId) throw new Error('scheduler requires a schedulerId');

  const heartbeat = createHeartbeat({
    adapter: platform.adapter, workerId: schedulerId, service: 'scheduler', now,
  });

  let started = false;
  let startPromise = null;
  let stopRequested = false;
  let hbTimer = null;
  let processedCount = 0;
  let consecutiveErrors = 0;
  let critical = false;
  let lastErrorCode = null;
  let lastErrorAt = null;
  let lastSummary = null;
  let sleepEntry = null;

  function log(level, event, fields) {
    if (logger && typeof logger[level] === 'function') logger[level](event, fields);
  }

  function noteError(error) {
    const classified = classifyJobError(error);
    lastErrorCode = classified.code || 'SCHEDULER_ERROR';
    lastErrorAt = now().toISOString();
    consecutiveErrors += 1;
    if (consecutiveErrors >= criticalErrorThreshold) critical = true;
  }

  async function beat() {
    try {
      await heartbeat.beat({
        processedCount, consecutiveErrors, lastErrorCode, lastErrorAt,
      });
    } catch (e) {
      noteError(e);
      log('error', 'scheduler_heartbeat_failed', { error_code: lastErrorCode });
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const entry = { timer: null, resolve: null };
      entry.resolve = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (sleepEntry === entry) sleepEntry = null;
        resolve();
      };
      entry.timer = setTimeout(entry.resolve, ms);
      sleepEntry = entry;
    });
  }

  function wake() {
    if (sleepEntry) sleepEntry.resolve();
  }

  async function scheduleTenant(tenantCtx, t, context) {
    const actor = schedulerId;
    const enqueuedJobs = [];
    let deduplicated = 0;
    const record = (job, dedup) => {
      if (dedup) deduplicated += 1;
      else enqueuedJobs.push(job.id);
    };

    if (context.day >= monthlyDay) {
      const articles = await tenantCtx.repos.articles.list();
      for (const article of articles.filter((a) => a.publication_status === 'published')) {
        const { job, deduplicated: dedup } = await tenantCtx.jobs.enqueue(
          'monthly_refresh',
          { schema_version: 1, article_id: article.id, period: context.period },
          {
            idempotencyKey: `monthly_refresh:${article.id}:${context.period}`,
            actor,
          },
        );
        record(job, dedup);
      }
    }

    const sources = await tenantCtx.repos.sources.list();
    for (const source of sources) {
      const key = sourceRevalidateKey(source.id, t, sourceRevalidateDays);
      const { job, deduplicated: dedup } = await tenantCtx.jobs.enqueue(
        'source_revalidate',
        { schema_version: 1, source_id: source.id, period: context.period },
        { idempotencyKey: key, actor },
      );
      record(job, dedup);
    }
    return { enqueuedJobs, deduplicated };
  }

  async function runOnce() {
    const t = now();
    const context = {
      period: utcPeriodKey(t),
      day: utcDayOfMonth(t),
    };
    const all = await platform.listTenants();
    const tenants = all.filter((tenant) => tenant.status === 'active');
    const summary = {
      period: context.period, tenants: tenants.length,
      enqueued: 0, deduplicated: 0, errors: 0, job_ids: [],
    };
    for (const tenant of tenants) {
      if (stopRequested) break;
      try {
        const tenantCtx = await platform.tenant(tenant.id);
        const result = await scheduleTenant(tenantCtx, t, context);
        summary.enqueued += result.enqueuedJobs.length;
        summary.deduplicated += result.deduplicated;
        summary.job_ids.push(...result.enqueuedJobs);
      } catch (e) {
        summary.errors += 1;
        const classified = classifyJobError(e);
        lastErrorCode = classified.code;
        lastErrorAt = now().toISOString();
        log('error', 'scheduler_tenant_failed', {
          tenant_id: tenant.id, error_code: classified.code,
        });
      }
    }
    lastSummary = summary;
    return summary;
  }

  async function tick() {
    try {
      const summary = await runOnce();
      processedCount += summary.enqueued;
      if (summary.errors > 0) {
        consecutiveErrors += summary.errors;
        if (consecutiveErrors >= criticalErrorThreshold) critical = true;
      } else {
        consecutiveErrors = 0;
        critical = false;
      }
      log('info', 'scheduler_tick', {
        period: summary.period,
        tenant_count: summary.tenants,
        enqueued: summary.enqueued,
        skipped: summary.deduplicated,
      });
      // Heartbeat is updated immediately after each tick in addition to the
      // periodic timer so readiness reflects scheduler progress.
      await beat();
    } catch (e) {
      noteError(e);
      log('error', 'scheduler_failed', { error_code: lastErrorCode });
      await beat();
    }
  }

  async function start() {
    if (started) return startPromise;
    started = true;
    stopRequested = false;
    try {
      await heartbeat.register();
    } catch (e) {
      noteError(e);
      log('error', 'scheduler_register_failed', { error_code: lastErrorCode });
    }
    hbTimer = setInterval(() => { beat(); }, heartbeatMs);
    startPromise = (async () => {
      while (!stopRequested) {
        await tick();
        if (stopRequested) break;
        await sleep(intervalMs);
      }
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
      await heartbeat.markStopped({
        processedCount, consecutiveErrors, lastErrorCode, lastErrorAt,
      });
    })();
    return startPromise;
  }

  async function stop({ timeoutMs = shutdownTimeoutMs } = {}) {
    stopRequested = true;
    wake();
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
      scheduler_id: schedulerId,
      running: started && !stopRequested,
      processed_count: processedCount,
      consecutive_errors: consecutiveErrors,
      critical,
      last_error_code: lastErrorCode,
      last_error_at: lastErrorAt,
      last_summary: lastSummary,
    };
  }

  return { schedulerId, heartbeat, runOnce, start, stop, state };
}
