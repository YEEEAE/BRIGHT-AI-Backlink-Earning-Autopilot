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

export function createOutboxService({ store, now = () => new Date() }) {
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
      const [existing] = await tx.select('outbox_events', {
        where: [['idempotency_key', 'eq', fields.idempotency_key]],
        limit: 1,
      });
      if (existing) return dedupeResult(existing, fields);
      let event;
      try {
        event = await tx.insert('outbox_events', {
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
        });
      } catch (e) {
        if (e.code === 'CONFLICT') {
          const [again] = await tx.select('outbox_events', {
            where: [['idempotency_key', 'eq', fields.idempotency_key]],
            limit: 1,
          });
          if (again) return dedupeResult(again, fields);
        }
        throw e;
      }
      await recordHistory(tx, event, 'enqueued', null, 'pending', fields.actor, {
        event_type: fields.event_type,
        idempotency_key: fields.idempotency_key,
      });
      return { event, deduplicated: false };
    });
  }

  async function claim(workerId, { leaseMs = 60_000, limit = 5 } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const t = now();
      const nowIso = t.toISOString();
      const candidates = await tx.select('outbox_events', {
        where: [
          ['status', 'in', ['pending', 'processing']],
          {
            any: [
              { all: [['status', 'eq', 'pending'], ['run_after', 'lte', nowIso]] },
              { all: [['status', 'eq', 'processing'], ['lease_expires_at', 'lte', nowIso]] },
            ],
          },
        ],
        orderBy: [['run_after', 'asc'], ['created_at', 'asc']],
        limit,
      });
      for (const event of candidates) {
        if (event.status === 'processing' && event.attempts >= event.max_attempts) {
          const dead = await tx.update('outbox_events', event.id, {
            status: 'dead', locked_by: null, lease_expires_at: null,
            last_error: event.last_error || 'lease expired after max attempts',
          });
          await recordHistory(tx, dead, 'dead_letter', 'processing', 'dead', workerId, {
            reason: 'lease expired after max attempts', attempts: event.attempts,
          });
          continue;
        }
        const updated = await tx.update('outbox_events', event.id, {
          status: 'processing',
          locked_by: workerId,
          lease_expires_at: new Date(t.getTime() + leaseMs).toISOString(),
          attempts: event.attempts + 1,
        });
        await recordHistory(tx, updated, 'processing', event.status, 'processing', workerId, {
          attempts: updated.attempts,
        });
        return updated;
      }
      return null;
    });
  }

  async function complete(eventId, { workerId, actor = 'system' } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const event = await tx.get('outbox_events', eventId);
      if (!event) throw err.notFound('outbox event');
      if (event.status !== 'processing') {
        throw err.conflict(`outbox event in ${event.status} cannot be completed`);
      }
      if (event.locked_by !== workerId) throw err.conflict('outbox event lease held by another worker');
      const updated = await tx.update('outbox_events', eventId, {
        status: 'completed',
        completed_at: now().toISOString(),
        locked_by: null,
        lease_expires_at: null,
      });
      await recordHistory(tx, updated, 'completed', 'processing', 'completed', actor, {});
      return updated;
    });
  }

  async function fail(eventId, { workerId, error, actor = 'system' } = {}) {
    if (!workerId) throw err.validation('workerId is required');
    return runAtomic(async (tx) => {
      const event = await tx.get('outbox_events', eventId);
      if (!event) throw err.notFound('outbox event');
      if (event.locked_by !== workerId) throw err.conflict('outbox event lease held by another worker');
      const lastError = String(error?.message || error || 'unknown error').slice(0, 500);
      if (event.attempts >= event.max_attempts) {
        const dead = await tx.update('outbox_events', eventId, {
          status: 'dead',
          locked_by: null,
          lease_expires_at: null,
          last_error: lastError,
        });
        await recordHistory(tx, dead, 'dead_letter', event.status, 'dead', actor, {
          attempts: event.attempts, error: lastError,
        });
        return dead;
      }
      const backoffMs = Math.min(2 ** event.attempts * 1000, 3_600_000);
      const updated = await tx.update('outbox_events', eventId, {
        status: 'pending',
        locked_by: null,
        lease_expires_at: null,
        last_error: lastError,
        run_after: new Date(now().getTime() + backoffMs).toISOString(),
      });
      await recordHistory(tx, updated, 'retry_scheduled', event.status, 'pending', actor, {
        attempts: event.attempts, error: lastError,
      });
      return updated;
    });
  }

  return {
    enqueue,
    claim,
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
