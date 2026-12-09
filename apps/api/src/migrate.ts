/**
 * One-off deployment step: `node dist/migrate.js [--seed]`.
 * Applies migrations (app + pg-boss); with --seed also inserts initial data.
 */
import { loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { runMigrations } from './db/migrations.js';
import { seedDatabase } from './seed/seed.js';
import { loadSeedData } from './seed/seed-data.js';

const config = loadConfig(process.env);
const withSeed = process.argv.includes('--seed');

await runMigrations(config.DATABASE_URL);
console.info('migrations applied');

if (withSeed) {
  const data = await loadSeedData();
  const database = createDatabase(config.DATABASE_URL);
  try {
    const inserted = await seedDatabase(database.db, data);
    console.info('seed applied (rows inserted):', inserted);
  } finally {
    await database.close();
  }
}
