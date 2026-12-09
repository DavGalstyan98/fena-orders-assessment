import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { createBoss } from './jobs/boss.js';

const config = loadConfig(process.env);
const database = createDatabase(config.DATABASE_URL);
const boss = createBoss({
  connectionString: config.DATABASE_URL,
  role: 'producer',
  onError: (error) => {
    app.log.error({ err: error }, 'pg-boss error');
  },
});
const app = buildApp({ config, pool: database.pool, db: database.db, boss });

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close(); // stops accepting connections, drains in-flight requests
    await boss.stop({ graceful: false }); // producer only: no jobs to drain
    await database.close();
    process.exit(0);
  } catch (error: unknown) {
    app.log.error({ err: error }, 'error during shutdown');
    process.exit(1);
  }
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

await boss.start();
await app.listen({ host: config.HOST, port: config.PORT });
