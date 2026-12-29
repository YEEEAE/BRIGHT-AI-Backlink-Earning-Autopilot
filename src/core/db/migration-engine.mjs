// Migration management (P04-03): registry, version, checksum, applied
// timestamp, idempotent re-run, checksum mismatch refusal, ordering checks and
// status reporting. Migrations are immutable once applied: any edit to an
// applied file stops the run.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MIGRATIONS_DIR = resolve(fileURLToPath(new URL('../../../migrations', import.meta.url)));

export class MigrationError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.details = details;
  }
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/i;

export function checksum(sql) {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export function loadMigrations(dir = DEFAULT_MIGRATIONS_DIR) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const migrations = [];
  const seenVersions = new Set();
  for (const file of files) {
    const m = file.match(FILE_PATTERN);
    if (!m) {
      throw new MigrationError('MIGRATION_NAME_INVALID', `invalid migration filename: ${file}`);
    }
    const version = m[1];
    if (seenVersions.has(version)) {
      throw new MigrationError('MIGRATION_VERSION_DUPLICATE', `duplicate migration version ${version}`);
    }
    seenVersions.add(version);
    const sql = readFileSync(join(dir, file), 'utf8');
    migrations.push({
      version,
      name: m[2],
      file,
      sql,
      checksum: checksum(sql),
    });
  }
  const versions = migrations.map((m) => m.version);
  const sorted = [...versions].sort();
  if (versions.join(',') !== sorted.join(',')) {
    throw new MigrationError('MIGRATION_ORDER_INVALID', 'migration files are not in ascending version order');
  }
  return migrations;
}

async function ensureMigrationTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      applied_by text NOT NULL DEFAULT current_user
    )`);
  await client.query('REVOKE ALL ON TABLE schema_migrations FROM PUBLIC');
}

async function readApplied(client) {
  const { rows } = await client.query(
    'SELECT version, name, checksum, applied_at, applied_by FROM schema_migrations ORDER BY version ASC',
  );
  return rows;
}

export async function migrationStatus({ client, dir = DEFAULT_MIGRATIONS_DIR } = {}) {
  if (!client) throw new MigrationError('MIGRATION_CLIENT_REQUIRED', 'a connected migration client is required');
  const migrations = loadMigrations(dir);
  await ensureMigrationTable(client);
  const applied = await readApplied(client);
  const appliedByVersion = new Map(applied.map((row) => [row.version, row]));
  const rows = migrations.map((m) => {
    const row = appliedByVersion.get(m.version);
    if (!row) return { version: m.version, name: m.name, file: m.file, state: 'pending', applied_at: null, checksum: m.checksum };
    const matches = row.checksum === m.checksum && row.name === m.name;
    return {
      version: m.version, name: m.name, file: m.file,
      state: matches ? 'applied' : 'checksum_mismatch',
      applied_at: row.applied_at, applied_by: row.applied_by,
      registered_checksum: row.checksum, checksum: m.checksum,
    };
  });
  const fileVersions = new Set(migrations.map((m) => m.version));
  for (const row of applied) {
    if (!fileVersions.has(row.version)) {
      rows.push({
        version: row.version, name: row.name, file: null, state: 'missing_from_registry',
        applied_at: row.applied_at, applied_by: row.applied_by, registered_checksum: row.checksum, checksum: null,
      });
    }
  }
  return {
    rows,
    applied: rows.filter((r) => r.state === 'applied').map((r) => r.version),
    pending: rows.filter((r) => r.state === 'pending').map((r) => r.version),
    mismatched: rows.filter((r) => r.state === 'checksum_mismatch').map((r) => r.version),
  };
}

export async function runMigrations({
  client,
  dir = DEFAULT_MIGRATIONS_DIR,
  appliedBy = 'migration-runner',
} = {}) {
  if (!client) throw new MigrationError('MIGRATION_CLIENT_REQUIRED', 'a connected migration client is required');
  const migrations = loadMigrations(dir);
  await ensureMigrationTable(client);
  const appliedRows = await readApplied(client);
  const appliedByVersion = new Map(appliedRows.map((row) => [row.version, row]));

  // Refuse any change to an already-applied migration before doing anything.
  for (const m of migrations) {
    const existing = appliedByVersion.get(m.version);
    if (!existing) continue;
    if (existing.name !== m.name || existing.checksum !== m.checksum) {
      throw new MigrationError(
        'MIGRATION_CHECKSUM_MISMATCH',
        `migration ${m.version}_${m.name} was modified after it was applied `
        + `(registered ${existing.checksum.slice(0, 12)}…, current ${m.checksum.slice(0, 12)}…)`,
        { version: m.version, file: m.file },
      );
    }
  }
  // Applied versions that are no longer present in the registry are refused.
  const fileVersions = new Set(migrations.map((m) => m.version));
  for (const row of appliedRows) {
    if (!fileVersions.has(row.version)) {
      throw new MigrationError(
        'MIGRATION_REGISTRY_MISSING',
        `applied migration ${row.version}_${row.name} is missing from the migration registry`,
        { version: row.version },
      );
    }
  }
  const pending = migrations.filter((m) => !appliedByVersion.has(m.version)).sort((a, b) => a.version.localeCompare(b.version));
  // Ordering: every migration with a lower version than a pending one must
  // already be applied (no gaps behind an applied migration).
  const maxApplied = appliedRows.length ? appliedRows[appliedRows.length - 1].version : null;
  if (maxApplied) {
    const behind = pending.filter((m) => m.version < maxApplied);
    if (behind.length) {
      throw new MigrationError(
        'MIGRATION_ORDER_INVALID',
        `pending migrations ${behind.map((m) => m.version).join(', ')} precede already-applied migration ${maxApplied}`,
      );
    }
  }

  const newlyApplied = [];
  for (const m of pending) {
    try {
      await client.query('BEGIN');
      await client.query(m.sql);
      await client.query(
        'INSERT INTO schema_migrations (version, name, checksum, applied_at, applied_by) VALUES ($1, $2, $3, now(), $4)',
        [m.version, m.name, m.checksum, String(appliedBy)],
      );
      await client.query('COMMIT');
      newlyApplied.push(m.version);
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* connection may be broken */ }
      throw new MigrationError(
        'MIGRATION_APPLY_FAILED',
        `migration ${m.version}_${m.name} failed: ${e.message}`,
        { version: m.version, file: m.file, cause: e.code || null },
      );
    }
  }
  const status = await migrationStatus({ client, dir });
  return {
    applied: newlyApplied,
    skipped: migrations.filter((m) => appliedByVersion.has(m.version)).map((m) => m.version),
    status,
  };
}

// Guard: never allow a test/migration command to touch the production
// database. Requires AUTOPILOT_TEST_DATABASE_URL, a "test" database name,
// non-production environment and mismatch with ANY configured database URL
// (AUTOPILOT_DATABASE_URL, AUTOPILOT_TEST_DATABASE_URL, DATABASE_URL,
// DATABASE_URL_UNPOOLED). Comparison ignores the username and protocol alias
// (postgres:// vs postgresql://) and rejects the same host+database even when
// the credentials differ.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function canonicalHost(rawHost) {
  const h = String(rawHost || '').toLowerCase().replace(/\.+$/, '');
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (LOOPBACK_HOSTS.has(h) || LOOPBACK_HOSTS.has(bare)) return 'loopback';
  return bare;
}

function parseDatabaseUrl(rawUrl, errorCodeForInvalid) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch {
    throw new MigrationError(errorCodeForInvalid, 'database URL is not a valid URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new MigrationError(errorCodeForInvalid, 'database URL must use postgres:// or postgresql://');
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  return {
    parsed,
    protocol: 'postgres',
    host: canonicalHost(parsed.hostname),
    port: parsed.port || '5432',
    dbName,
    dbKey: dbName.toLowerCase(),
  };
}

export function assertIsolatedTestDatabase(rawUrl, env = process.env) {
  if (!rawUrl) {
    throw new MigrationError('TEST_DB_URL_REQUIRED', 'AUTOPILOT_TEST_DATABASE_URL is required; refusing to run without an isolated test database');
  }
  if (env.NODE_ENV === 'production') {
    throw new MigrationError('TEST_DB_PRODUCTION_REFUSED', 'refusing test database operations with NODE_ENV=production');
  }
  const target = parseDatabaseUrl(rawUrl, 'TEST_DB_URL_INVALID');
  if (!/test/i.test(target.dbName)) {
    throw new MigrationError('TEST_DB_NAME_REFUSED', `test database name "${target.dbName}" must contain "test"`);
  }

  // Every configured database URL is protected, including the test URL itself
  // when it was pointed at a production URL.
  const protectedEnvNames = [
    'AUTOPILOT_DATABASE_URL', 'AUTOPILOT_TEST_DATABASE_URL',
    'DATABASE_URL', 'DATABASE_URL_UNPOOLED',
  ];
  for (const name of protectedEnvNames) {
    const protectedUrl = env[name];
    if (!protectedUrl) continue;
    // The configured test URL is the expected target when it is the argument;
    // it is still validated against every production URL below.
    if (name === 'AUTOPILOT_TEST_DATABASE_URL' && protectedUrl === rawUrl) continue;
    let other;
    try { other = parseDatabaseUrl(protectedUrl, 'TEST_DB_PRODUCTION_REFUSED'); } catch {
      continue; // malformed unrelated env value is not a usable target
    }
    const sameHostAndDb = other.host === target.host && other.dbKey === target.dbKey;
    const sameNormalized = other.host === target.host
      && other.port === target.port && other.dbKey === target.dbKey;
    if (sameHostAndDb || sameNormalized) {
      throw new MigrationError(
        'TEST_DB_PRODUCTION_REFUSED',
        `test database URL matches configured ${name} (same host and database)`,
        { matched_env: name },
      );
    }
  }
  return target.parsed;
}
