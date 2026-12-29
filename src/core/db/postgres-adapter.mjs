// PostgreSQL adapter (P04-01/P04-02): connection pool, parameterized queries,
// transaction-scoped tenant context via set_config('app.tenant_id', $1, true),
// consistent error mapping, connection cleanup and graceful shutdown.
// No SQL identifier ever comes from untrusted input: tables are allowlisted and
// columns are validated against information_schema before being quoted.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { TABLES, isAppendOnly } from '../store.mjs';
import { err, ResearchError } from '../errors.mjs';

const { Pool } = pg;

// Normalize driver types to match the memory adapter: timestamps as ISO
// strings, dates as plain strings, numerics/int8 as JS numbers.
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10)); // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric
pg.types.setTypeParser(1082, (v) => v); // date
pg.types.setTypeParser(1114, (v) => new Date(`${String(v).replace(' ', 'T')}Z`).toISOString());
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString()); // timestamptz

const KNOWN_TABLES = new Set(TABLES);
const IDENT = /^[a-z_][a-z0-9_]*$/;

function q(identifier) {
  if (!IDENT.test(identifier)) throw err.validation(`invalid SQL identifier ${identifier}`);
  return `"${identifier}"`;
}

function assertTable(table) {
  if (!KNOWN_TABLES.has(table)) throw err.validation(`${table} is not a known table`);
}

function mapPgError(e, table = 'database') {
  if (e instanceof ResearchError) return e;
  const code = e?.code;
  if (code === '23505') return err.conflict(`unique violation on ${table} (${e.constraint || 'unique'})`);
  if (code === '23503') {
    return err.validation(`foreign key violation on ${table}: referenced row is missing or belongs to another tenant`);
  }
  if (code === '23502') return err.validation(`not null violation on ${table}.${e.column || 'column'}`);
  if (code === '23514') return err.validation(`check constraint violation on ${table} (${e.constraint || 'check'})`);
  if (code === '22P02' || code === '22001' || code === '22003' || code === '22007' || code === '22008') {
    return err.validation(`invalid input value for ${table}`);
  }
  if (code === '42501') {
    return err.forbidden(`database refused operation on ${table} (row-level security or privileges)`);
  }
  return e;
}

function normalizeValue(value, isJsonb) {
  const v = value === undefined ? null : value;
  if (!isJsonb) return v;
  if (v === null) return null;
  return JSON.stringify(v);
}

export function createPostgresAdapter({
  connectionString,
  poolConfig = {},
  now = () => new Date(),
} = {}) {
  if (!connectionString) throw err.validation('PostgreSQL connection string is required');
  const pool = new Pool({
    connectionString,
    max: poolConfig.max ?? 10,
    idleTimeoutMillis: poolConfig.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: poolConfig.connectionTimeoutMillis ?? 5_000,
    statement_timeout: poolConfig.statementTimeoutMs ?? 15_000,
    application_name: poolConfig.applicationName ?? 'brightai-autopilot',
    allowExitOnIdle: false,
  });
  // Idle-client errors must not crash the process; never log connection data.
  pool.on('error', () => {});

  const columnsCache = new Map();

  async function getColumns(rawQuery, table) {
    if (columnsCache.has(table)) return columnsCache.get(table);
    const { rows } = await rawQuery(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1
       ORDER BY ordinal_position`,
      [table],
    );
    if (!rows.length) throw err.notFound(`table ${table}`);
    const meta = new Map(rows.map((r) => [r.column_name, r.data_type]));
    columnsCache.set(table, meta);
    return meta;
  }

  function makeExecutor(rawQuery) {
    const run = async (sql, params, table) => {
      try {
        return await rawQuery(sql, params);
      } catch (e) {
        throw mapPgError(e, table);
      }
    };

    function assertColumns(cols, table, names) {
      for (const name of names) {
        if (!cols.has(name)) throw err.validation(`unknown column ${table}.${name}`);
      }
    }

    function buildCondition(cond, params, cols, table) {
      if (Array.isArray(cond)) {
        const [col, op, value] = cond;
        assertColumns(cols, table, [col]);
        const c = q(col);
        switch (op) {
          case 'eq':
            if (value === null || value === undefined) return `${c} IS NULL`;
            params.push(value);
            return `${c} = $${params.length}`;
          case 'neq':
            if (value === null || value === undefined) return `${c} IS NOT NULL`;
            params.push(value);
            return `${c} <> $${params.length}`;
          case 'in': {
            if (!Array.isArray(value) || value.length === 0) return 'FALSE';
            const placeholders = value.map((v) => { params.push(v); return `$${params.length}`; });
            return `${c} IN (${placeholders.join(', ')})`;
          }
          case 'gt': params.push(value); return `${c} > $${params.length}`;
          case 'gte': params.push(value); return `${c} >= $${params.length}`;
          case 'lt': params.push(value); return `${c} < $${params.length}`;
          case 'lte': params.push(value); return `${c} <= $${params.length}`;
          case 'isNull': return `${c} IS NULL`;
          case 'notNull': return `${c} IS NOT NULL`;
          case 'ltColumn':
          case 'lteColumn':
          case 'gtColumn':
          case 'gteColumn': {
            assertColumns(cols, table, [value]);
            const opSql = { ltColumn: '<', lteColumn: '<=', gtColumn: '>', gteColumn: '>=' }[op];
            return `${c} ${opSql} ${q(value)}`;
          }
          case 'domainOrSubdomain':
            params.push(value);
            return `($${params.length} = ${c} OR $${params.length} LIKE '%.' || ${c})`;
          default:
            throw err.validation(`unknown filter operator ${op}`);
        }
      }
      if (cond && typeof cond === 'object') {
        if (Array.isArray(cond.any)) {
          if (!cond.any.length) return 'FALSE';
          return `(${cond.any.map((c) => buildCondition(c, params, cols, table)).join(' OR ')})`;
        }
        if (Array.isArray(cond.all)) {
          if (!cond.all.length) return 'TRUE';
          return `(${cond.all.map((c) => buildCondition(c, params, cols, table)).join(' AND ')})`;
        }
      }
      throw err.validation('invalid filter condition');
    }

    function buildWhere(where, params, cols, table) {
      if (!where || !where.length) return '';
      const parts = where.map((c) => buildCondition(c, params, cols, table));
      return parts.length ? ` WHERE ${parts.join(' AND ')}` : '';
    }

    return {
      async insert(table, fields) {
        assertTable(table);
        const cols = await getColumns(rawQuery, table);
        const data = { ...(fields || {}) };
        if (cols.has('id') && data.id === undefined) data.id = randomUUID();
        const nowIso = now().toISOString();
        if (cols.has('created_at') && data.created_at === undefined) data.created_at = nowIso;
        if (cols.has('updated_at') && data.updated_at === undefined) data.updated_at = nowIso;
        const entries = Object.entries(data);
        for (const [key] of entries) {
          if (!cols.has(key)) throw err.validation(`unknown column ${table}.${key}`);
        }
        if (!entries.length) {
          const res = await run(`INSERT INTO ${q(table)} DEFAULT VALUES RETURNING *`, [], table);
          return res.rows[0];
        }
        const names = [];
        const placeholders = [];
        const params = [];
        for (const [key, value] of entries) {
          const type = cols.get(key);
          const isJsonb = type === 'jsonb';
          names.push(q(key));
          params.push(normalizeValue(value, isJsonb));
          placeholders.push(isJsonb ? `$${params.length}::jsonb` : `$${params.length}`);
        }
        const sql = `INSERT INTO ${q(table)} (${names.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`;
        const res = await run(sql, params, table);
        if (!res.rows.length) throw err.validation(`insert into ${table} returned no row`);
        return res.rows[0];
      },

      // Atomic idempotent insert: INSERT ... ON CONFLICT (cols) DO NOTHING.
      // ON CONFLICT does not abort the enclosing transaction, so a concurrent
      // duplicate can be read back safely inside the same transaction.
      async insertIfAbsent(table, fields, conflictColumns = []) {
        assertTable(table);
        if (!Array.isArray(conflictColumns) || conflictColumns.length === 0) {
          throw err.validation('insertIfAbsent requires conflict columns');
        }
        const cols = await getColumns(rawQuery, table);
        assertColumns(cols, table, conflictColumns);
        const data = { ...(fields || {}) };
        if (cols.has('id') && data.id === undefined) data.id = randomUUID();
        const nowIso = now().toISOString();
        if (cols.has('created_at') && data.created_at === undefined) data.created_at = nowIso;
        if (cols.has('updated_at') && data.updated_at === undefined) data.updated_at = nowIso;
        const entries = Object.entries(data);
        for (const [key] of entries) {
          if (!cols.has(key)) throw err.validation(`unknown column ${table}.${key}`);
        }
        const names = [];
        const placeholders = [];
        const params = [];
        for (const [key, value] of entries) {
          const type = cols.get(key);
          const isJsonb = type === 'jsonb';
          names.push(q(key));
          params.push(normalizeValue(value, isJsonb));
          placeholders.push(isJsonb ? `$${params.length}::jsonb` : `$${params.length}`);
        }
        const conflictSql = conflictColumns.map(q).join(', ');
        const sql = `INSERT INTO ${q(table)} (${names.join(', ')}) VALUES (${placeholders.join(', ')}) `
          + `ON CONFLICT (${conflictSql}) DO NOTHING RETURNING *`;
        const res = await run(sql, params, table);
        if (res.rows.length) return { row: res.rows[0], inserted: true };
        const lookupParams = [];
        const lookupSql = conflictColumns.map((col) => {
          const value = data[col];
          lookupParams.push(normalizeValue(value, cols.get(col) === 'jsonb'));
          return `${q(col)} = $${lookupParams.length}`;
        }).join(' AND ');
        const existing = await run(
          `SELECT * FROM ${q(table)} WHERE ${lookupSql} LIMIT 1`, lookupParams, table,
        );
        if (!existing.rows.length) {
          throw err.conflict(`conflict on ${table}(${conflictColumns.join(',')}) could not be resolved`);
        }
        return { row: existing.rows[0], inserted: false };
      },

      async update(table, id, patch) {
        assertTable(table);
        if (isAppendOnly(table)) throw err.forbidden(`${table} is append-only`);
        const cols = await getColumns(rawQuery, table);
        const data = { ...(patch || {}) };
        delete data.id;
        delete data.tenant_id;
        delete data.created_at;
        delete data.updated_at;
        const names = Object.keys(data);
        for (const key of names) {
          if (!cols.has(key)) throw err.validation(`unknown column ${table}.${key}`);
        }
        const sets = [];
        const params = [];
        for (const key of names) {
          const type = cols.get(key);
          const isJsonb = type === 'jsonb';
          params.push(normalizeValue(data[key], isJsonb));
          sets.push(`${q(key)} = ${isJsonb ? `$${params.length}::jsonb` : `$${params.length}`}`);
        }
        if (cols.has('updated_at')) {
          params.push(now().toISOString());
          sets.push(`${q('updated_at')} = $${params.length}`);
        }
        if (!sets.length) sets.push(`${q('id')} = ${q('id')}`);
        params.push(id);
        const sql = `UPDATE ${q(table)} SET ${sets.join(', ')} WHERE ${q('id')} = $${params.length} RETURNING *`;
        const res = await run(sql, params, table);
        if (!res.rows.length) throw err.notFound(`${table} ${id}`);
        return res.rows[0];
      },

      // Conditional multi-row update. Returns the updated rows (possibly empty)
      // instead of throwing, so callers can treat zero rows as a lease/state
      // conflict without aborting the transaction.
      async updateWhere(table, where = [], patch = {}) {
        assertTable(table);
        if (isAppendOnly(table)) throw err.forbidden(`${table} is append-only`);
        const cols = await getColumns(rawQuery, table);
        const data = { ...(patch || {}) };
        delete data.id;
        delete data.tenant_id;
        delete data.created_at;
        delete data.updated_at;
        const names = Object.keys(data);
        for (const key of names) {
          if (!cols.has(key)) throw err.validation(`unknown column ${table}.${key}`);
        }
        const sets = [];
        const params = [];
        for (const key of names) {
          const type = cols.get(key);
          const isJsonb = type === 'jsonb';
          params.push(normalizeValue(data[key], isJsonb));
          sets.push(`${q(key)} = ${isJsonb ? `$${params.length}::jsonb` : `$${params.length}`}`);
        }
        if (cols.has('updated_at')) {
          params.push(now().toISOString());
          sets.push(`${q('updated_at')} = $${params.length}`);
        }
        if (!sets.length) sets.push(`${q('id')} = ${q('id')}`);
        const whereSql = buildWhere(where, params, cols, table);
        const res = await run(
          `UPDATE ${q(table)} SET ${sets.join(', ')}${whereSql} RETURNING *`, params, table,
        );
        return res.rows;
      },

      // Atomic claim using SELECT ... FOR UPDATE SKIP LOCKED. The row lock and
      // the update happen in one statement; two concurrent workers can never
      // claim the same row. Increment columns are computed in SQL.
      async claimOne(table, { where = [], orderBy = [], set = {}, increment = {} } = {}) {
        assertTable(table);
        if (isAppendOnly(table)) throw err.forbidden(`${table} is append-only`);
        const cols = await getColumns(rawQuery, table);
        const sets = [];
        const params = [];
        for (const [key, value] of Object.entries(set || {})) {
          assertColumns(cols, table, [key]);
          const isJsonb = cols.get(key) === 'jsonb';
          params.push(normalizeValue(value, isJsonb));
          sets.push(`${q(key)} = ${isJsonb ? `$${params.length}::jsonb` : `$${params.length}`}`);
        }
        for (const [key, amount] of Object.entries(increment || {})) {
          assertColumns(cols, table, [key]);
          params.push(amount);
          sets.push(`${q(key)} = ${q(key)} + $${params.length}`);
        }
        if (cols.has('updated_at')) {
          params.push(now().toISOString());
          sets.push(`${q('updated_at')} = $${params.length}`);
        }
        if (!sets.length) sets.push(`${q('id')} = ${q('id')}`);
        const whereSql = buildWhere(where, params, cols, table);
        let orderSql = '';
        if (orderBy && orderBy.length) {
          const parts = orderBy.map(([col, dir = 'asc']) => {
            assertColumns(cols, table, [col]);
            if (dir !== 'asc' && dir !== 'desc') throw err.validation('invalid sort direction');
            return `${q(col)} ${dir.toUpperCase()}`;
          });
          orderSql = ` ORDER BY ${parts.join(', ')}`;
        }
        const sql = `UPDATE ${q(table)} SET ${sets.join(', ')} `
          + `WHERE ${q('id')} IN (SELECT ${q('id')} FROM ${q(table)}${whereSql}`
          + `${orderSql} LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`;
        const res = await run(sql, params, table);
        return res.rows[0] || null;
      },

      async delete(table, id) {
        assertTable(table);
        if (isAppendOnly(table)) throw err.forbidden(`${table} is append-only`);
        const res = await run(`DELETE FROM ${q(table)} WHERE ${q('id')} = $1`, [id], table);
        return res.rowCount > 0;
      },

      async get(table, id) {
        assertTable(table);
        const res = await run(`SELECT * FROM ${q(table)} WHERE ${q('id')} = $1`, [id], table);
        return res.rows[0] || null;
      },

      async select(table, { where = [], orderBy = [], limit = null, offset = 0 } = {}) {
        assertTable(table);
        const cols = await getColumns(rawQuery, table);
        const params = [];
        const whereSql = buildWhere(where, params, cols, table);
        let orderSql = '';
        if (orderBy && orderBy.length) {
          const parts = orderBy.map(([col, dir = 'asc']) => {
            assertColumns(cols, table, [col]);
            if (dir !== 'asc' && dir !== 'desc') throw err.validation('invalid sort direction');
            return `${q(col)} ${dir.toUpperCase()}`;
          });
          orderSql = ` ORDER BY ${parts.join(', ')}`;
        }
        let limitSql = '';
        if (limit !== null && limit !== undefined) {
          if (!Number.isInteger(limit) || limit < 0) throw err.validation('limit must be a non-negative integer');
          params.push(limit);
          limitSql += ` LIMIT $${params.length}`;
        }
        if (offset) {
          if (!Number.isInteger(offset) || offset < 0) throw err.validation('offset must be a non-negative integer');
          params.push(offset);
          limitSql += ` OFFSET $${params.length}`;
        }
        const res = await run(`SELECT * FROM ${q(table)}${whereSql}${orderSql}${limitSql}`, params, table);
        return res.rows;
      },

      async count(table, { where = [] } = {}) {
        assertTable(table);
        const cols = await getColumns(rawQuery, table);
        const params = [];
        const whereSql = buildWhere(where, params, cols, table);
        const res = await run(`SELECT count(*)::int AS count FROM ${q(table)}${whereSql}`, params, table);
        return res.rows[0]?.count ?? 0;
      },

      async countGroups(table, { columns = [], where = [] } = {}) {
        assertTable(table);
        if (!Array.isArray(columns) || !columns.length) throw err.validation('countGroups requires columns');
        const cols = await getColumns(rawQuery, table);
        assertColumns(cols, table, columns);
        const params = [];
        const whereSql = buildWhere(where, params, cols, table);
        const colsSql = columns.map(q).join(', ');
        const res = await run(
          `SELECT ${colsSql}, count(*)::int AS count FROM ${q(table)}${whereSql} GROUP BY ${colsSql}`,
          params, table,
        );
        return res.rows;
      },

      async deleteWhere(table, where = []) {
        assertTable(table);
        if (isAppendOnly(table)) throw err.forbidden(`${table} is append-only`);
        if (!where || !where.length) throw err.validation('deleteWhere requires a filter');
        const cols = await getColumns(rawQuery, table);
        const params = [];
        const whereSql = buildWhere(where, params, cols, table);
        const res = await run(`DELETE FROM ${q(table)}${whereSql}`, params, table);
        return res.rowCount;
      },
    };
  }

  const clientQuery = (client) => async (sql, params) => client.query(sql, params);

  function makeTxAdapter(client) {
    const executor = makeExecutor(clientQuery(client));
    return {
      kind: 'postgres',
      inTransaction: true,
      ...executor,
      async runTenantOperation() { throw err.conflict('nested tenant transaction is not supported'); },
      async withTenantTransaction() { throw err.conflict('nested tenant transaction is not supported'); },
      async withTransaction() { throw err.conflict('nested transaction is not supported'); },
      async close() {},
    };
  }

  async function cleanupClient(client, broken) {
    let failed = broken;
    if (!failed) {
      try {
        await client.query("SELECT set_config('app.tenant_id', '', false), set_config('app.lookup_key_hash', '', false)");
      } catch {
        failed = true;
      }
    }
    client.release(failed ? true : undefined);
  }

  const poolQuery = async (sql, params) => pool.query(sql, params);
  const baseExecutor = makeExecutor(poolQuery);

  const adapter = {
    kind: 'postgres',
    inTransaction: false,
    ...baseExecutor,

    async runTenantOperation(tenantId, fn) {
      if (!tenantId) throw err.validation('tenantId is required');
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [String(tenantId)]);
        const result = await fn(makeTxAdapter(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
        throw mapPgError(e);
      } finally {
        await cleanupClient(client, broken);
      }
    },

    async withTenantTransaction(tenantId, fn) {
      return adapter.runTenantOperation(tenantId, fn);
    },

    async withTransaction(fn) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await fn(makeTxAdapter(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
        throw mapPgError(e);
      } finally {
        await cleanupClient(client, broken);
      }
    },

    // Atomic fixed-window rate limit counter (platform-level, no tenant RLS
    // because bucket keys are hashed opaque identifiers with no PII).
    async incrementRateLimit({ key, scope, windowStart, now: at = now() }) {
      const res = await pool.query(
        `INSERT INTO rate_limit_buckets (id, bucket_key, scope, window_start, count, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 1, $5, $5)
         ON CONFLICT (bucket_key) DO UPDATE
           SET count = rate_limit_buckets.count + 1, updated_at = EXCLUDED.updated_at
         RETURNING count, window_start`,
        [randomUUID(), key, scope, windowStart.toISOString(), at.toISOString()],
      );
      return { count: res.rows[0].count, window_start: res.rows[0].window_start };
    },

    async cleanupRateLimit({ before }) {
      const res = await pool.query(
        'DELETE FROM rate_limit_buckets WHERE window_start < $1', [before.toISOString()],
      );
      return res.rowCount;
    },

    async authenticateApiKey(keyHash) {
      if (!keyHash) return null;
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.lookup_key_hash', $1, true)", [String(keyHash)]);
        const res = await client.query(
          `SELECT k.id AS key_id, k.actor_id, k.tenant_id,
                  k.status AS key_status, k.key_hint,
                  a.name AS actor_name, a.role, a.status AS actor_status
           FROM actor_api_keys k
           JOIN tenant_actors a ON a.id = k.actor_id AND a.tenant_id = k.tenant_id
           WHERE k.key_hash = $1`,
          [String(keyHash)],
        );
        await client.query('COMMIT');
        return res.rows[0] || null;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { broken = true; }
        throw mapPgError(e, 'actor_api_keys');
      } finally {
        await cleanupClient(client, broken);
      }
    },

    async ping() {
      const started = Date.now();
      await pool.query('SELECT 1');
      return { ok: true, latency_ms: Date.now() - started };
    },
    async close() { await pool.end(); },
    pool,
  };

  return adapter;
}
