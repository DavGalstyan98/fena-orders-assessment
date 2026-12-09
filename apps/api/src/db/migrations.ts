import { fileURLToPath } from 'node:url';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { PgBoss } from 'pg-boss';
import pg from 'pg';

import { ensureQueues } from '../jobs/queues.js';

/** Same relative location from src/db and dist/db. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/**
 * Applies the application's SQL migrations, installs/upgrades the pg-boss schema and creates
 * the job queues.
 * Idempotent: already-applied migrations are skipped (tracked in drizzle.__drizzle_migrations).
 * Runs as a separate one-off step before api/worker start, never on every instance boot.
 */
export async function runMigrations(connectionString: string): Promise<void> {
  const pool = new pg.Pool({ connectionString, max: 1 });
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }

  // Starting pg-boss with maintenance and scheduling disabled only creates/migrates its schema.
  const boss = new PgBoss({ connectionString, supervise: false, schedule: false, migrate: true });
  let bossError: Error | undefined;
  boss.on('error', (error) => {
    bossError = error;
  });
  await boss.start();
  try {
    await ensureQueues(boss);
  } finally {
    await boss.stop({ graceful: false });
  }
  if (bossError !== undefined) throw bossError;
}
