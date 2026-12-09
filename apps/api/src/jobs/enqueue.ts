import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss, type SendOptions } from 'pg-boss';

import type { Tx } from '../db/client.js';

/**
 * The only sanctioned way to create a job (enforced by ESLint `no-restricted-syntax`).
 *
 * The job row is inserted through the caller's transaction connection, so it
 * commits or rolls back together with the business change (transactional outbox).
 * Verified by docs/evidence/pgboss-drizzle-tx-spike.mjs and transactional-enqueue.test.ts.
 *
 * Returns the job id, or null when pg-boss deduplicates the job (e.g. singletonKey).
 */
export async function enqueue(
  boss: PgBoss,
  tx: Tx,
  queue: string,
  data: object,
  options: Omit<SendOptions, 'db'> = {},
): Promise<string | null> {
  return boss.send(queue, data, { ...options, db: fromDrizzle(tx, sql) });
}
