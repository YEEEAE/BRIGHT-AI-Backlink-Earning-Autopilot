// Transactional outbox dispatcher (P05-04). Claims events atomically with a
// lease, runs a registered handler inside the tenant-scoped transaction, and
// records append-only history. External integrations are DISABLED by default:
// types whose handler is not enabled are never claimed, stay visible as
// blocked/pending in metrics, and are not retried pointlessly.
//
// Delivery semantics are at-least-once for external effects. Exactly-once is
// not claimed: the stable event.idempotency_key is passed to consumers so they
// can deduplicate.
import { classifyJobError, PermanentJobError } from '../core/job-errors.mjs';
import { createHeartbeat } from './heartbeat.mjs';

export function createOutboxDispatcher({
  platform, config = {}, logger = null, now = () => new Date(),
  handlers = {}, leaseMs = config.jobLeaseMs ?? 60_000,
} = {}) {
  const registry = new Map();
  // BRIGHT AI publication integration stays disabled until its dedicated
  // phase is approved. P09 outreach has its own explicit provider/flag gate.
  const externalIntegrationsEnabled = false;

  function normalizeHandler(definition) {
    if (typeof definition === 'function') {
      return { enabled: () => true, handle: definition };
    }
    if (definition && typeof definition.handle === 'function') {
      return {
        enabled: typeof definition.enabled === 'function' ? definition.enabled : () => true,
        handle: definition.handle,
      };
    }
    throw new Error('outbox handler must be a function or { enabled, handle }');
  }

  // Built-in handler definitions. They exist as interfaces for the integration
  // phase but are fail-closed: enabled() is false unless the explicit flag is
  // set AND credentials exist. In PHASE 05 no external call is made.
  const builtins = {
    'brightai.research_article.publish': {
      enabled: () => Boolean(externalIntegrationsEnabled && config.brightAiPublishEnabled
        && config.brightAiBaseUrl && config.brightAiApiKey),
      async handle(event, ctx) {
        const article = await ctx.repos.articles.byId(event.payload.article_id);
        if (!article) throw new PermanentJobError('article not found', { code: 'RESOURCE_NOT_FOUND', category: 'resource_missing' });
        return ctx.brightAi.publishResearchArticle(article, {
          idempotencyKey: event.idempotency_key,
        });
      },
    },
    'brightai.backlink.won': {
      enabled: () => Boolean(externalIntegrationsEnabled && config.brightAiPublishEnabled
        && config.brightAiBaseUrl && config.brightAiApiKey),
      async handle(event, ctx) {
        const backlink = await ctx.monitoring.byId(event.payload.backlink_id);
        if (!backlink) throw new PermanentJobError('backlink not found', { code: 'RESOURCE_NOT_FOUND', category: 'resource_missing' });
        return ctx.brightAi.notifyBacklinkWon(backlink, {
          idempotencyKey: event.idempotency_key,
        });
      },
    },
    'outreach.email.send': {
      // P09 governed delivery: enabled only when a sender adapter is wired,
      // matches the configured provider, and AUTOPILOT_OUTREACH_SENDING_ENABLED
      // is true. The handler re-validates approval, suppression and limits
      // inside the outbox transaction before any provider call.
      enabled: () => Boolean(platform.outreachSenderEnabled?.()),
      async handle(event, ctx) {
        if (typeof ctx.outreach?.dispatchOutboxSend !== 'function') {
          throw new PermanentJobError('outreach service is unavailable', { code: 'OUTREACH_UNAVAILABLE' });
        }
        return ctx.outreach.dispatchOutboxSend(event, { actor: event.actor || 'outbox-worker' });
      },
    },
  };

  for (const [type, def] of Object.entries(builtins)) registry.set(type, normalizeHandler(def));
  for (const [type, def] of Object.entries(handlers || {})) {
    registry.set(type, normalizeHandler(def));
  }

  function supportedEventTypes() {
    const types = [];
    for (const [type, handler] of registry.entries()) {
      let enabled = false;
      try { enabled = Boolean(handler.enabled()); } catch { enabled = false; }
      if (enabled) types.push(type);
    }
    return types;
  }

  function isSupported(type) {
    const handler = registry.get(type);
    if (!handler) return false;
    try { return Boolean(handler.enabled()); } catch { return false; }
  }

  async function claimNext(tenantCtx, workerId) {
    const eventTypes = supportedEventTypes();
    if (!eventTypes.length) return null;
    return tenantCtx.outbox.claim(workerId, { leaseMs, eventTypes, actor: workerId });
  }

  async function dispatchEvent(tenantCtx, event, workerId) {
    const handler = registry.get(event.event_type);
    if (!handler) {
      throw new PermanentJobError(`unsupported outbox event_type ${event.event_type}`, {
        code: 'UNSUPPORTED_EVENT_TYPE',
      });
    }
    let enabled = false;
    try { enabled = Boolean(handler.enabled()); } catch { enabled = false; }
    if (!enabled) {
      throw new PermanentJobError(`outbox event_type ${event.event_type} is blocked in this phase`, {
        code: 'BLOCKED',
      });
    }
    const attempt = event.attempts;
    let heartbeat = null;
    const intervalMs = Math.max(50, Math.floor(leaseMs / 3));
    heartbeat = setInterval(async () => {
      try {
        await tenantCtx.outbox.renew(event.id, { workerId, attempt, leaseMs });
        if (logger) {
          logger.debug('outbox_lease_renewed', {
            tenant_id: event.tenant_id, outbox_event_id: event.id, attempt,
          });
        }
      } catch {
        // Lease lost; completion/failure will refuse and roll back.
      }
    }, intervalMs);
    if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
    try {
      const result = await tenantCtx.transaction(async (txCtx) => {
        const handlerResult = await handler.handle(event, txCtx);
        await txCtx.outbox.complete(event.id, { workerId, attempt, actor: workerId });
        return handlerResult;
      });
      return { status: 'completed', outbox_event_id: event.id, result };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  async function processClaimed(tenantCtx, event, workerId, { classifyError = classifyJobError } = {}) {
    const attempt = event.attempts;
    const started = Date.now();
    try {
      const outcome = await dispatchEvent(tenantCtx, event, workerId);
      if (logger) {
        logger.info('outbox_event_completed', {
          tenant_id: event.tenant_id, outbox_event_id: event.id, attempt,
          duration_ms: Date.now() - started, outcome: 'completed',
        });
      }
      return outcome;
    } catch (e) {
      const classified = classifyError(e);
      const leaseLost = /lease/i.test(String(e?.message || ''))
        && /another worker|stale|expired|no longer owned/i.test(String(e?.message || ''));
      if (leaseLost) {
        if (logger) {
          logger.warn('outbox_event_lease_lost', {
            tenant_id: event.tenant_id, outbox_event_id: event.id, attempt,
            duration_ms: Date.now() - started, outcome: 'lease_lost', error_code: 'LEASE_LOST',
          });
        }
        return { status: 'lease_lost', outbox_event_id: event.id, error: e };
      }
      try {
        const updated = await tenantCtx.outbox.fail(event.id, {
          workerId, attempt, error: e,
          errorCode: classified.code, retryable: classified.retryable, actor: workerId,
        });
        if (logger) {
          logger.warn('outbox_event_failed', {
            tenant_id: event.tenant_id, outbox_event_id: event.id, attempt,
            duration_ms: Date.now() - started,
            outcome: updated.status === 'dead' ? 'dead' : 'retry',
            error_code: classified.code,
          });
        }
        return { status: updated.status, outbox_event_id: event.id, error: e };
      } catch (failError) {
        if (logger) {
          logger.warn('outbox_event_lease_lost', {
            tenant_id: event.tenant_id, outbox_event_id: event.id, attempt,
            duration_ms: Date.now() - started, outcome: 'lease_lost', error_code: 'LEASE_LOST',
          });
        }
        return { status: 'lease_lost', outbox_event_id: event.id, error: failError };
      }
    }
  }

  async function runOnce(workerId, { tenantId = null } = {}) {
    const tenants = tenantId
      ? [await platform.tenant(tenantId)]
      : (await platform.listTenants())
        .filter((t) => t.status === 'active')
        .map((t) => platform.tenant(t.id));
    const resolved = await Promise.all(tenants);
    for (const tenantCtx of resolved) {
      const event = await claimNext(tenantCtx, workerId);
      if (!event) continue;
      if (logger) {
        logger.info('outbox_event_claimed', {
          tenant_id: event.tenant_id, outbox_event_id: event.id,
          attempt: event.attempts, outcome: 'processing',
        });
      }
      return processClaimed(tenantCtx, event, workerId);
    }
    return null;
  }

  return {
    registry,
    supportedEventTypes,
    isSupported,
    claimNext,
    dispatchEvent,
    processClaimed,
    runOnce,
    retryHandlerFailed: (e) => classifyJobError(e),
    now,
  };
}

// Long-running dispatcher loop with its own heartbeat, concurrency slots and
// graceful shutdown. Uses the same dispatch/claim code as runOnce so tests can
// exercise either the loop or a single deterministic step.
export function createOutboxDispatcherRunner({
  dispatcher,
  platform,
  workerId,
  logger = null,
  concurrency = 1,
  pollMs = 1000,
  heartbeatMs = 10_000,
  shutdownTimeoutMs = 15_000,
  criticalErrorThreshold = 5,
  now = () => new Date(),
} = {}) {
  if (!dispatcher) throw new Error('dispatcher runner requires a dispatcher');
  if (!platform) throw new Error('dispatcher runner requires a platform');
  if (!workerId) throw new Error('dispatcher runner requires a workerId');

  const c = Math.max(1, Number(concurrency) || 1);
  const heartbeat = createHeartbeat({
    adapter: platform.adapter, workerId, service: 'dispatcher', now,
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

  function noteSystemError(error) {
    const classified = classifyJobError(error);
    lastErrorCode = classified.code || 'DISPATCHER_ERROR';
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
      noteSystemError(e);
      log('error', 'dispatcher_heartbeat_failed', { error_code: lastErrorCode });
    }
  }

  async function slotLoop() {
    while (!stopRequested) {
      try {
        const result = await dispatcher.runOnce(workerId);
        if (!result) {
          consecutiveErrors = 0;
          critical = false;
          await sleep(pollMs);
          continue;
        }
        if (result.status === 'completed') processedCount += 1;
        if (result.status === 'retry' || result.status === 'dead') {
          lastErrorCode = 'OUTBOX_EVENT_FAILED';
          lastErrorAt = now().toISOString();
        }
        consecutiveErrors = 0;
        critical = false;
      } catch (e) {
        noteSystemError(e);
        log('error', 'dispatcher_loop_failed', { error_code: lastErrorCode });
        await sleep(pollMs);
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
      log('error', 'dispatcher_register_failed', { error_code: lastErrorCode });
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
    };
  }

  return { workerId, heartbeat, start, stop, state };
}
