// Transactional Outbox (P04-05). External effects are recorded inside the
// same database transaction as the originating operation. States:
//   pending -> processing -> completed
//   processing -> pending (retry with backoff) -> ... -> dead (dead-letter)
// Idempotency keys are stable per (tenant, key); reusing a key with a
// different payload is refused. History rows are append-only.
// No network/send/publish happens here: the worker that drains the outbox is
// PHASE 05.
import { createHash } from 'node:crypto';
import { err } from './errors.mjs';
import { computeBackoffMs } from './retry-policy.mjs';

export const OUTBOX_STATUSES = ['pending', 'processing', 'completed', 'dead'];

export function stableStringify(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number'
    || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  throw err.validation('payload must be JSON-serializable');
}

export function hashOutboxPayload(payload) {
  return createHash('sha256').update(stableStringify(payload), 'utf8').digest('hex');
}

function reqText(input, field, max = 200) {
  const v = input?.[field];
  if (typeof v !== 'string' || !v.trim()) throw err.validation(`${field} is required`);
  if (v.length > max) throw err.validation(`${field} exceeds ${max} chars`);
  return v.trim();
}

function normalizeInput(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw err.validation('outbox event must be an object');
  }
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
    throw err.validation('outbox payload must be a JSON object');
  }
  let runAfter = now().toISOString();
  if (input.run_after !== undefined && input.run_after !== null) {
    const parsed = Date.parse(input.run_after);
    if (Number.isNaN(parsed)) throw err.validation('run_after must be a valid timestamp');
    runAfter = new Date(parsed).toISOString();
  }
  const maxAttempts = input.max_attempts === undefined ? 5 : Number(input.max_attempts);
  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw err.validation('max_attempts must be a positive integer');
  }
  const payload = JSON.parse(JSON.stringify(input.payload));
  return {
    event_type: reqText(input, 'event_type'),
    aggregate_type: reqText(input, 'aggregate_type'),
    aggregate_id: reqText(input, 'aggregate_id'),
    idempotency_key: reqText(input, 'idempotency_key', 400),
    payload,
    payload_hash: hashOutboxPayload(payload),
    run_after: runAfter,
    max_attempts: maxAttempts,
    actor: typeof input.actor === 'string' && input.actor.trim() ? input.actor.trim().slice(0, 200) : 'system',
  };
}

function dedupeResult(existing, fields) {
  if (existing.payload_hash !== fields.payload_hash) {
    throw err.conflict('outbox idempotency key was already used with a different payload');
  }
  return { event: existing, deduplicated: true };
}

export function createOutboxService({ store, now = () => new Date(), retry = {} } = {}) {
  const backoffMsFor = (attempts) => computeBackoffMs(attempts, retry);
  const runAtomic = (fn) => {
    if (store.inTransaction) return fn(store);
    return store.transaction((tx) => fn(tx));
  };

  async function recordHistory(tx, event, action, fromStatus, toStatus, actor, details = {}) {
    return tx.insert('outbox_event_history', {
      outbox_id: event.id,
      action,
      from_status: fromStatus,
      to_status: toStatus,
      actor,
      details,
    });
  }

  async function enqueue(input) {
    const fields = normalizeInput(input, now);
    return runAtomic(async (tx) => {
      // Atomic idempotent insert: no SELECT-then-INSERT race, and a duplicate
      // never leaves the PostgreSQL transaction in an aborted state.
      const { row: event, inserted } = await tx.insertIfAbsent('outbox_events', {
        event_type: fields.event_type,
        aggregate_type: fields.aggregate_type,
        aggregate_id: fields.aggregate_id,
        idempotency_key: fields.idempotency_key,
        payload: fields.payload,
        payload_hash: fields.payload_hash,
        status: 'pending',
        attempts: 0,
        max_attempts: fields.max_attempts,
        run_after: fields.run_after,
        locked_by: null,
        lease_expires_at: null,
        last_error: null,
        completed_at: null,
        started_at: null,
        finished_at: null,
        last_error_code: null,
      }, ['tenant_id', 'idempotency_key']);
      if (!inserted) return dedupeResult(event, fields);
      await recordHistory(tx, event, 'enqueued', null, 'pending', fields.actor, {
        event_type: fields.event_type,
        idempotency_key: fields.idempotency_key,
      });
      return { event, deduplicated: false };
    });
  }

  async function claim(workerId, {
    leaseMs = 60_000, limit = 5, eventTypes = null, retryable = true, actor = null,
  } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    if (eventTypes !== null && (!Array.isArray(eventTypes) || eventTypes.length === 0)) return null;
    return runAtomic(async (tx) => {
      const t = now();
      const nowIso = t.toISOString();
      const baseWhere = [
        ['status', 'in', ['pending', 'processing']],
        ['attempts', 'ltColumn', 'max_attempts'],
        ['run_after', 'lte', nowIso],
        {
          any: [
            { all: [['status', 'eq', 'pending']] },
            { all: [['status', 'eq', 'processing'], ['lease_expires_at', 'lte', nowIso]] },
          ],
        },
      ];
      if (Array.isArray(eventTypes)) baseWhere.push(['event_type', 'in', eventTypes]);

      // Dead-letter rows whose lease expired after spending their last attempt.
      const exhausted = await tx.updateWhere('outbox_events', [
        ['status', 'eq', 'processing'],
        ['lease_expires_at', 'lte', nowIso],
        ['attempts', 'gteColumn', 'max_attempts'],
      ], {
        status: 'dead',
        locked_by: null,
        lease_expires_at: null,
        last_error: 'lease expired after max attempts',
        last_error_code: 'LEASE_EXPIRED_MAX_ATTEMPTS',
        finished_at: nowIso,
      });
      for (const dead of exhausted) {
        await recordHistory(tx, dead, 'dead_letter', 'processing', 'dead', actor || workerId, {
          reason: 'lease expired after max attempts', attempts: dead.attempts,
        });
      }

      // The limit parameter is honored by claiming one row per call: callers
      // loop until null. Atomicity comes from FOR UPDATE SKIP LOCKED.
      const claimed = await tx.claimOne('outbox_events', {
        where: baseWhere,
        orderBy: [['run_after', 'asc'], ['created_at', 'asc']],
        set: {
          status: 'processing',
          locked_by: workerId,
          lease_expires_at: new Date(t.getTime() + leaseMs).toISOString(),
          started_at: nowIso,
        },
        increment: { attempts: 1 },
      });
      if (!claimed) return null;
      await recordHistory(tx, claimed, 'processing', claimed.attempts > 1 ? 'processing' : 'pending',
        'processing', workerId, { attempts: claimed.attempts });
      return claimed;
    });
  }

  function leaseCondition(eventId, workerId, attempt, nowIso) {
    const where = [
      ['id', 'eq', eventId],
      ['status', 'eq', 'processing'],
      ['locked_by', 'eq', workerId],
      ['lease_expires_at', 'gt', nowIso],
    ];
    if (attempt !== undefined && attempt !== null) where.push(['attempts', 'eq', attempt]);
    return where;
  }

  async function renew(eventId, { workerId, attempt = null, leaseMs = 60_000 } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const rows = await tx.updateWhere('outbox_events',
        leaseCondition(eventId, workerId, attempt, t.toISOString()), {
          lease_expires_at: new Date(t.getTime() + leaseMs).toISOString(),
        });
      if (!rows.length) {
        const existing = await tx.get('outbox_events', eventId);
        if (!existing) throw err.notFound('outbox event');
        throw err.conflict('outbox event lease is no longer owned by this worker');
      }
      return rows[0];
    });
  }

  async function complete(eventId, { workerId, attempt = null, actor = 'system' } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const rows = await tx.updateWhere('outbox_events',
        leaseCondition(eventId, workerId, attempt, t.toISOString()), {
          status: 'completed',
          completed_at: t.toISOString(),
          finished_at: t.toISOString(),
          locked_by: null,
          lease_expires_at: null,
        });
      if (!rows.length) {
        const existing = await tx.get('outbox_events', eventId);
        if (!existing) throw err.notFound('outbox event');
        throw err.conflict(`outbox event lease held by another worker or expired (event in ${existing.status})`);
      }
      const updated = rows[0];
      await recordHistory(tx, updated, 'completed', 'processing', 'completed', actor, {});
      return updated;
    });
  }

  async function fail(eventId, {
    workerId, attempt = null, error, errorCode = null, retryable = true, actor = 'system',
  } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const tIso = t.toISOString();
      const event = await tx.get('outbox_events', eventId);
      if (!event) throw err.notFound('outbox event');
      const lastError = String(error?.message || error || 'unknown error').slice(0, 500);
      const dead = !retryable || event.attempts >= event.max_attempts;
      const rows = await tx.updateWhere('outbox_events',
        leaseCondition(eventId, workerId, attempt, tIso),
        dead
          ? {
            status: 'dead',
            locked_by: null,
            lease_expires_at: null,
            last_error: lastError,
            last_error_code: errorCode || (retryable ? 'MAX_ATTEMPTS_REACHED' : 'NON_RETRYABLE'),
            finished_at: tIso,
          }
          : {
            status: 'pending',
            locked_by: null,
            lease_expires_at: null,
            last_error: lastError,
            last_error_code: errorCode || 'RETRYABLE',
            run_after: new Date(t.getTime() + backoffMsFor(event.attempts)).toISOString(),
          });
      if (!rows.length) {
        throw err.conflict('outbox event lease held by another worker or expired');
      }
      const updated = rows[0];
      if (dead) {
        await recordHistory(tx, updated, 'dead_letter', 'processing', 'dead', actor, {
          attempts: event.attempts, error: lastError, error_code: updated.last_error_code,
        });
      } else {
        await recordHistory(tx, updated, 'retry_scheduled', 'processing', 'pending', actor, {
          attempts: event.attempts, error: lastError, error_code: updated.last_error_code,
        });
      }
      return updated;
    });
  }

  return {
    enqueue,
    claim,
    renew,
    complete,
    fail,
    byId: (id) => store.get('outbox_events', id),
    list: ({ status = null } = {}) => store.select('outbox_events', {
      where: status ? [['status', 'eq', status]] : [],
      orderBy: [['created_at', 'asc']],
    }),
    history: (eventId) => store.select('outbox_event_history', {
      where: [['outbox_id', 'eq', eventId]],
      orderBy: [['created_at', 'asc']],
    }),
  };
}
