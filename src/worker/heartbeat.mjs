// Worker/scheduler/dispatcher heartbeat (P05-06). Stored in the database so
// readiness is visible from any process and survives restarts; memory adapter
// uses the same table when no PostgreSQL is configured.
export function createHeartbeat({
  adapter, workerId, service, now = () => new Date(),
}) {
  if (!adapter) throw new Error('heartbeat requires a storage adapter');
  if (!workerId) throw new Error('heartbeat requires a workerId');
  if (!['worker', 'scheduler', 'dispatcher'].includes(service)) {
    throw new Error(`unknown heartbeat service ${service}`);
  }
  let startedAt = null;

  async function register() {
    const ts = now().toISOString();
    startedAt = ts;
    const { inserted } = await adapter.insertIfAbsent('worker_heartbeats', {
      worker_id: workerId,
      service,
      status: 'running',
      started_at: ts,
      last_seen_at: ts,
      processed_count: 0,
      consecutive_errors: 0,
      last_error_code: null,
      last_error_at: null,
      created_at: ts,
      updated_at: ts,
    }, ['worker_id']);
    const patch = {
      service,
      status: 'running',
      started_at: ts,
      last_seen_at: ts,
      processed_count: 0,
      consecutive_errors: 0,
      last_error_code: null,
      last_error_at: null,
    };
    if (!inserted) {
      await adapter.updateWhere('worker_heartbeats', [['worker_id', 'eq', workerId]], patch);
    }
    return ts;
  }

  async function beat({
    processedCount = 0,
    consecutiveErrors = 0,
    lastErrorCode = null,
    lastErrorAt = null,
    status = 'running',
  } = {}) {
    const ts = now().toISOString();
    const patch = {
      status,
      last_seen_at: ts,
      processed_count: processedCount,
      consecutive_errors: consecutiveErrors,
      last_error_code: lastErrorCode,
      last_error_at: lastErrorAt,
    };
    const { inserted } = await adapter.insertIfAbsent('worker_heartbeats', {
      worker_id: workerId,
      service,
      status,
      started_at: startedAt || ts,
      last_seen_at: ts,
      processed_count: processedCount,
      consecutive_errors: consecutiveErrors,
      last_error_code: lastErrorCode,
      last_error_at: lastErrorAt,
      created_at: ts,
      updated_at: ts,
    }, ['worker_id']);
    if (!inserted) {
      await adapter.updateWhere('worker_heartbeats', [['worker_id', 'eq', workerId]], patch);
    }
    return ts;
  }

  async function markStopped(stats = {}) {
    try {
      await beat({ ...stats, status: 'stopped' });
    } catch {
      // Shutdown must continue even when the heartbeat write fails.
    }
  }

  return {
    worker_id: workerId, service, register, beat, markStopped,
  };
}
