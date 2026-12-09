import type { FastifyInstance } from 'fastify';
import type { PgBoss } from 'pg-boss';

import { type AppConfig, buildApp } from '../../src/app.js';
import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import { createBoss } from '../../src/jobs/boss.js';
import { seedDatabase } from '../../src/seed/seed.js';
import { loadSeedData } from '../../src/seed/seed-data.js';
import { createMigratedDatabase } from './test-database.js';

export interface TestApp {
  readonly app: FastifyInstance;
  readonly database: DatabaseHandle;
  readonly boss: PgBoss;
  readonly databaseUrl: string;
  readonly bossErrors: Error[];
  close(): Promise<void>;
}

/** The real HTTP app over a fresh, migrated and seeded database (own DB per test file). */
export const TEST_APP_CONFIG: AppConfig = {
  LOG_LEVEL: 'silent',
  ENABLE_DEV_TOOLS: false,
  // Effectively unlimited, except in the rate-limit test, which sets its own limit.
  RATE_LIMIT_MAX: 1_000_000,
  RATE_LIMIT_WINDOW_SECONDS: 60,
};

export async function startTestApp(config: Partial<AppConfig> = {}): Promise<TestApp> {
  const databaseUrl = await createMigratedDatabase();
  const database = createDatabase(databaseUrl);
  await seedDatabase(database.db, await loadSeedData());
  const bossErrors: Error[] = [];
  const boss = createBoss({
    connectionString: databaseUrl,
    role: 'producer',
    onError: (error) => bossErrors.push(error),
  });
  await boss.start();
  const app = buildApp({
    config: { ...TEST_APP_CONFIG, ...config },
    pool: database.pool,
    db: database.db,
    boss,
  });
  return {
    app,
    database,
    boss,
    databaseUrl,
    bossErrors,
    async close() {
      await app.close();
      await boss.stop({ graceful: false });
      await database.close();
    },
  };
}
