import { pino } from 'pino';

import { loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { createBoss } from './jobs/boss.js';
import { startWorker } from './jobs/worker.js';
import { createSmtpMailer } from './modules/notifications/mailer.js';

const config = loadConfig(process.env);
const log = pino({ level: config.LOG_LEVEL, name: 'worker' });
const database = createDatabase(config.DATABASE_URL);
const boss = createBoss({
  connectionString: config.DATABASE_URL,
  role: 'worker',
  onError: (error) => {
    log.error({ err: error }, 'pg-boss error');
  },
});

const mailer = createSmtpMailer(config);

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutting down');
  try {
    // Stop fetching and wait for in-flight jobs; unfinished ones are retried after expireInSeconds.
    await boss.stop({ graceful: true, timeout: 30_000 });
    mailer.close();
    await database.close();
    process.exit(0);
  } catch (error: unknown) {
    log.error({ err: error }, 'error during shutdown');
    process.exit(1);
  }
}

process.once('SIGTERM', (signal) => void shutdown(signal));
process.once('SIGINT', (signal) => void shutdown(signal));

await boss.start();
await startWorker({
  db: database.db,
  boss,
  log,
  mailer,
  emailRetry: {
    retryLimit: config.EMAIL_RETRY_LIMIT,
    retryDelaySeconds: config.EMAIL_RETRY_DELAY_SECONDS,
    retryDelayMaxSeconds: config.EMAIL_RETRY_DELAY_MAX_SECONDS,
    expireInSeconds: 60,
  },
});
log.info('worker started');
