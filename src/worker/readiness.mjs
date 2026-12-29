// Health / readiness / metrics (P05-04). Separates liveness (API process
// responding) from readiness (database reachable, worker/dispatcher/scheduler
// heartbeats fresh, no critical error loop, queue state readable). The public
// readiness snapshot never includes worker ids, tenant ids, credentials or
// payloads; metrics is platform-admin only and likewise carries no secrets.
import { scopedStore } from '../core/store.mjs';

function maxIso(values) {
  let best = null;
  for (const v of values) {
    if (!v) continue;
    if (best === null || String(v) > best) best = String(v);
  }
  return best;
}

function parseTime(value) {
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

export function createReadiness({ platform, config, now = () => new Date() }) {
  const staleAfterMs = config.workerStaleAfterMs ?? 60_000;
  const criticalThreshold = config.workerCriticalErrorThreshold ?? 5;

  async function databaseCheck() {
    const started = Date.now();
    try {
      if (typeof platform.adapter?.ping === 'function') {
        await platform.adapter.ping();
      } else {
        await platform.listTenants();
      }
      return { ok: true, adapter: platform.storageKind, latency_ms: Date.now() - started };
    } catch (e) {
      return {
        ok: false, adapter: platform.storageKind, latency_ms: Date.now() - started,
        error_code: e?.code || 'DB_UNAVAILABLE',
      };
    }
  }

  function summarizeService(rows, service, { required = true } = {}) {
    const t = now().getTime();
    const mine = rows.filter((r) => r.service === service);
    let active = 0;
    let stale = 0;
    let stopped = 0;
    const freshLastSeen = [];
    for (const row of mine) {
      const last = parseTime(row.last_seen_at);
      const isFresh = last !== null && (t - last) <= staleAfterMs;
      if (row.status === 'running' && isFresh) {
        active += 1;
        freshLastSeen.push(row.last_seen_at);
      } else if (row.status === 'running') {
        stale += 1;
      } else {
        stopped += 1;
      }
    }
    return {
      required,
      ok: required ? active > 0 : true,
      active,
      stale,
      stopped,
      total: mine.length,
      last_seen_at: maxIso(freshLastSeen) || maxIso(mine.map((r) => r.last_seen_at)),
    };
  }

  function criticalErrors(rows) {
    const t = now().getTime();
    const affected = [];
    for (const row of rows) {
      if (row.status !== 'running') continue;
      const last = parseTime(row.last_seen_at);
      const fresh = last !== null && (t - last) <= staleAfterMs;
      if (fresh && Number(row.consecutive_errors || 0) >= criticalThreshold) {
        affected.push(row);
      }
    }
    const services = [...new Set(affected.map((r) => r.service))].sort();
    return {
      threshold: criticalThreshold,
      ok: affected.length === 0,
      count: affected.length,
      services,
    };
  }

  async function backlogForTenants(tenants) {
    const jobs = { queued: 0, running: 0, dead: 0 };
    const outbox = { pending: 0, processing: 0, dead: 0 };
    for (const tenant of tenants) {
      const scoped = scopedStore(platform.adapter, tenant.id);
      const jobGroups = await scoped.countGroups('research_jobs', { columns: ['status'] });
      for (const g of jobGroups) {
        if (g.status in jobs) jobs[g.status] += g.count;
      }
      const outboxGroups = await scoped.countGroups('outbox_events', { columns: ['status'] });
      for (const g of outboxGroups) {
        if (g.status in outbox) outbox[g.status] += g.count;
      }
    }
    return {
      available: true,
      tenants: tenants.length,
      jobs,
      outbox,
      // Dead-letter work needs human attention but is not a liveness failure.
      has_dead_letter: jobs.dead > 0 || outbox.dead > 0,
    };
  }

  async function collect() {
    const database = await databaseCheck();
    let heartbeatRows = [];
    let heartbeatsError = null;
    if (database.ok) {
      try {
        heartbeatRows = await platform.adapter.select('worker_heartbeats', {
          orderBy: [['last_seen_at', 'asc']],
        });
      } catch (e) {
        heartbeatsError = e?.code || 'HEARTBEAT_UNAVAILABLE';
      }
    }
    const worker = summarizeService(heartbeatRows, 'worker', { required: true });
    const dispatcher = summarizeService(heartbeatRows, 'dispatcher', { required: true });
    const schedulerRequired = config.schedulerEnabled !== false;
    const scheduler = summarizeService(heartbeatRows, 'scheduler', { required: schedulerRequired });
    const critical = criticalErrors(heartbeatRows);

    let backlog = { available: false };
    let tenants = [];
    if (database.ok && !heartbeatsError) {
      try {
        const all = await platform.listTenants();
        tenants = all.filter((t) => t.status === 'active');
        backlog = await backlogForTenants(tenants);
      } catch (e) {
        backlog = { available: false, error_code: e?.code || 'BACKLOG_UNAVAILABLE' };
      }
    }

    const checks = { api: { ok: true }, database, worker, scheduler, dispatcher };
    if (heartbeatsError) checks.heartbeats = { ok: false, error_code: heartbeatsError };
    const ready = Boolean(
      database.ok
      && worker.ok
      && dispatcher.ok
      && scheduler.ok
      && critical.ok
      && backlog.available
      && !heartbeatsError,
    );

    const snapshot = {
      status: ready ? 'ready' : 'not_ready',
      ready,
      timestamp: now().toISOString(),
      checks,
      backlog,
      critical_errors: critical,
    };
    return { snapshot, raw: { heartbeatRows, tenants } };
  }

  async function snapshot() {
    const { snapshot: s } = await collect();
    return s;
  }

  async function metrics() {
    const { snapshot: s, raw } = await collect();
    let rateLimitBuckets = null;
    try {
      rateLimitBuckets = await platform.adapter.count('rate_limit_buckets');
    } catch { rateLimitBuckets = null; }
    return {
      ...s,
      storage_adapter: platform.storageKind,
      rate_limit_buckets: rateLimitBuckets,
      service_heartbeats: raw.heartbeatRows.map((r) => ({
        worker_id: r.worker_id,
        service: r.service,
        status: r.status,
        started_at: r.started_at,
        last_seen_at: r.last_seen_at,
        processed_count: r.processed_count,
        consecutive_errors: r.consecutive_errors,
        last_error_code: r.last_error_code || null,
        last_error_at: r.last_error_at || null,
      })),
    };
  }

  return { snapshot, metrics, databaseCheck };
}
