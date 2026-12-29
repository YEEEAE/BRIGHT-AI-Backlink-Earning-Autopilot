// Migration CLI. Test-only by design: it refuses to run unless
// AUTOPILOT_TEST_DATABASE_URL points at an isolated, non-production test
// database (see assertIsolatedTestDatabase). Never run against production.
import pg from 'pg';
import { resolve } from 'node:path';
import {
  assertIsolatedTestDatabase,
  migrationStatus,
  runMigrations,
  DEFAULT_MIGRATIONS_DIR,
} from './migration-engine.mjs';

const { Client } = pg;

async function main() {
  const args = new Set(process.argv.slice(2));
  const url = process.env.AUTOPILOT_TEST_DATABASE_URL;
  assertIsolatedTestDatabase(url, process.env);
  const dir = process.env.AUTOPILOT_MIGRATIONS_DIR
    ? resolve(process.env.AUTOPILOT_MIGRATIONS_DIR)
    : DEFAULT_MIGRATIONS_DIR;
  const client = new Client({ connectionString: url, application_name: 'autopilot-migrate-cli' });
  await client.connect();
  try {
    if (args.has('--status')) {
      const status = await migrationStatus({ client, dir });
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const result = await runMigrations({ client, dir, appliedBy: process.env.USER || 'migrate-cli' });
    console.log(JSON.stringify({
      applied: result.applied,
      skipped: result.skipped,
      pending: result.status.pending,
      mismatched: result.status.mismatched,
    }, null, 2));
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`${e.code || 'MIGRATION_ERROR'}: ${e.message}`);
  process.exitCode = 1;
});
