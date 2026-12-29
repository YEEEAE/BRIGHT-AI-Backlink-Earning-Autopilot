// In-memory async adapter (test adapter). Exposes the same async store
// contract as the PostgreSQL adapter: parameter-free insert/update/delete/get,
// declarative select/count/countGroups/deleteWhere, tenant transactions and
// API-key authentication. It never pretends to be durable; it exists so the
// repository and service layers can be exercised without PostgreSQL.
import { Store, TABLES } from '../store.mjs';
import { err } from '../errors.mjs';

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function matchesCondition(row, cond) {
  if (Array.isArray(cond)) {
    const [col, op, value] = cond;
    const actual = row[col];
    switch (op) {
      case 'eq':
        if (value === null || value === undefined) return actual === null || actual === undefined;
        return actual === value;
      case 'neq': return actual !== value;
      case 'in': return Array.isArray(value) && value.includes(actual);
      case 'gt': return actual !== null && actual !== undefined && actual > value;
      case 'gte': return actual !== null && actual !== undefined && actual >= value;
      case 'lt': return actual !== null && actual !== undefined && actual < value;
      case 'lte': return actual !== null && actual !== undefined && actual <= value;
      case 'isNull': return actual === null || actual === undefined;
      case 'notNull': return actual !== null && actual !== undefined;
      case 'ltColumn': return actual !== null && actual !== undefined && row[value] !== null && row[value] !== undefined && actual < row[value];
      case 'lteColumn': return actual !== null && actual !== undefined && row[value] !== null && row[value] !== undefined && actual <= row[value];
      case 'gtColumn': return actual !== null && actual !== undefined && row[value] !== null && row[value] !== undefined && actual > row[value];
      case 'gteColumn': return actual !== null && actual !== undefined && row[value] !== null && row[value] !== undefined && actual >= row[value];
      case 'domainOrSubdomain':
        return typeof actual === 'string'
          && (actual === value || String(value).endsWith(`.${actual}`));
      default: throw err.validation(`unknown filter operator ${op}`);
    }
  }
  if (isPlainObject(cond)) {
    if (Array.isArray(cond.any)) return cond.any.some((c) => matchesCondition(row, c));
    if (Array.isArray(cond.all)) return cond.all.every((c) => matchesCondition(row, c));
  }
  throw err.validation('invalid filter condition');
}

function matchesWhere(row, where = []) {
  return where.every((cond) => matchesCondition(row, cond));
}

function compareSort(a, b) {
  if (a === b) return 0;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const as = String(a); const bs = String(b);
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function sortRows(rows, orderBy = []) {
  if (!orderBy.length) return rows;
  return [...rows].sort((x, y) => {
    for (const [col, dir = 'asc'] of orderBy) {
      const a = x[col]; const b = y[col];
      const aNull = a === null || a === undefined;
      const bNull = b === null || b === undefined;
      if (aNull && bNull) continue;
      if (aNull) return dir === 'desc' ? -1 : 1;
      if (bNull) return dir === 'desc' ? 1 : -1;
      const cmp = compareSort(a, b);
      if (cmp !== 0) return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

function snapshotTables(store) {
  return Object.fromEntries(Object.entries(store.tables).map(([table, map]) => [
    table, new Map([...map].map(([id, row]) => [id, structuredClone(row)])),
  ]));
}

function restoreTables(store, snapshot) {
  for (const [table, map] of Object.entries(snapshot)) store.tables[table] = map;
}

export function createMemoryAdapter({ now = () => new Date(), store = new Store({ now }) } = {}) {
  // Transactions are serialized so concurrent workers see the same isolation
  // guarantees as PostgreSQL row locks (claiming/leasing tests rely on it).
  let txChain = Promise.resolve();
  const serialize = (fn) => {
    const run = txChain.then(fn, fn);
    txChain = run.then(() => undefined, () => undefined);
    return run;
  };
  const txView = () => Object.create(adapter, { inTransaction: { value: true } });

  const base = {
    kind: 'memory',
    inTransaction: false,
    async insert(table, fields) { return store.insert(table, fields); },
    async insertIfAbsent(table, fields, conflictColumns = []) {
      return store.insertIfAbsent(table, fields, conflictColumns);
    },
    async update(table, id, patch) { return store.update(table, id, patch); },
    async updateWhere(table, where = [], patch = {}) {
      if (['research_verification_logs', 'audit_logs', 'backlink_checks',
        'evidence_records', 'outbox_event_history'].includes(table)) {
        throw err.forbidden(`${table} is append-only`);
      }
      const rows = store.all(table).filter((row) => matchesWhere(row, where));
      const updated = [];
      for (const row of rows) {
        updated.push(store.update(table, row.id, patch));
      }
      return updated;
    },
    async claimOne(table, { where = [], orderBy = [], set = {}, increment = {} } = {}) {
      if (['research_verification_logs', 'audit_logs', 'backlink_checks',
        'evidence_records', 'outbox_event_history'].includes(table)) {
        throw err.forbidden(`${table} is append-only`);
      }
      const matches = sortRows(store.all(table).filter((row) => matchesWhere(row, where)), orderBy);
      const row = matches[0];
      if (!row) return null;
      const patch = { ...set };
      for (const [col, amount] of Object.entries(increment || {})) {
        patch[col] = (row[col] ?? 0) + amount;
      }
      return store.update(table, row.id, patch);
    },
    async incrementRateLimit({ key, scope, windowStart, now: at = now() }) {
      const existing = store.findOne('rate_limit_buckets', (r) => r.bucket_key === key);
      const ts = at.toISOString();
      if (existing) {
        const updated = store.update('rate_limit_buckets', existing.id, {
          count: existing.count + 1, updated_at: ts,
        });
        return { count: updated.count, window_start: updated.window_start };
      }
      const created = store.insert('rate_limit_buckets', {
        bucket_key: key, scope, window_start: windowStart.toISOString(), count: 1,
        created_at: ts, updated_at: ts,
      });
      return { count: created.count, window_start: created.window_start };
    },
    async cleanupRateLimit({ before }) {
      const cutoff = before.toISOString();
      let removed = 0;
      for (const [id, row] of [...store.tables.rate_limit_buckets.entries()]) {
        if (String(row.window_start) < cutoff) {
          store.tables.rate_limit_buckets.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
    async delete(table, id) { return store.delete(table, id); },
    async get(table, id) { return store.get(table, id); },
    async select(table, { where = [], orderBy = [], limit = null, offset = 0 } = {}) {
      let rows = store.all(table).filter((row) => matchesWhere(row, where));
      rows = sortRows(rows, orderBy);
      if (offset) rows = rows.slice(offset);
      if (limit !== null && limit !== undefined) rows = rows.slice(0, limit);
      return rows;
    },
    async count(table, { where = [] } = {}) {
      return store.all(table).filter((row) => matchesWhere(row, where)).length;
    },
    async countGroups(table, { columns = [], where = [] } = {}) {
      const groups = new Map();
      for (const row of store.all(table).filter((r) => matchesWhere(r, where))) {
        const key = JSON.stringify(columns.map((c) => row[c] ?? null));
        const entry = groups.get(key) || {
          ...Object.fromEntries(columns.map((c) => [c, row[c] ?? null])), count: 0,
        };
        entry.count += 1;
        groups.set(key, entry);
      }
      return [...groups.values()];
    },
    async deleteWhere(table, where = []) {
      if (['research_verification_logs', 'audit_logs', 'backlink_checks',
        'evidence_records', 'outbox_event_history'].includes(table)) {
        throw err.forbidden(`${table} is append-only`);
      }
      let removed = 0;
      const map = store.tables[table];
      if (!map) throw err.validation(`${table} is not a known table`);
      for (const [id, row] of [...map.entries()]) {
        if (matchesWhere(row, where)) {
          map.delete(id);
          removed += 1;
        }
      }
      return removed;
    },
    // Single tenant-scoped operation context. Memory has no cross-request
    // isolation risk; logical context is enough for parameter parity.
    async runTenantOperation(tenantId, fn) {
      if (!tenantId) throw err.validation('tenantId is required');
      return fn(txView());
    },
    async withTenantTransaction(tenantId, fn) {
      if (!tenantId) throw err.validation('tenantId is required');
      return serialize(async () => {
        const snapshot = snapshotTables(store);
        try {
          return await fn(txView());
        } catch (e) {
          restoreTables(store, snapshot);
          throw e;
        }
      });
    },
    async withTransaction(fn) {
      return serialize(async () => {
        const snapshot = snapshotTables(store);
        try {
          return await fn(txView());
        } catch (e) {
          restoreTables(store, snapshot);
          throw e;
        }
      });
    },
    async authenticateApiKey(keyHash) {
      if (!keyHash) return null;
      const apiKeys = store.all('actor_api_keys').filter((k) => k.key_hash === keyHash);
      for (const key of apiKeys) {
        const actor = store.get('tenant_actors', key.actor_id);
        if (!actor || actor.tenant_id !== key.tenant_id) continue;
        return {
          key_id: key.id, actor_id: key.actor_id, tenant_id: key.tenant_id,
          key_status: key.status, key_hint: key.key_hint,
          actor_name: actor.name, role: actor.role, actor_status: actor.status,
        };
      }
      return null;
    },
    async ping() { return { ok: true, latency_ms: 0 }; },
    async close() { /* nothing to close */ },
    rawStore: store,
  };
  const adapter = base;
  return adapter;
}

export function isKnownTable(table) { return TABLES.includes(table); }
