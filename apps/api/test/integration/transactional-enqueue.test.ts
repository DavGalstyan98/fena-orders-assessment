/**
 * A job enqueued through `enqueue(tx, …)` commits or rolls back
 * together with the business change. This is the guarantee the confirmation email,
 * order expiry and refund processing depend on (docs/DECISIONS.md).
 *
 * Uses a test-only table to isolate the queue behaviour; orders.test.ts re-checks the guarantee
 * on the real order-creation transaction.
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import { createBoss } from '../../src/jobs/boss.js';
import { enqueue } from '../../src/jobs/enqueue.js';
import { createMigratedDatabase } from '../helpers/test-database.js';

let database: DatabaseHandle;
let boss: PgBoss;
const bossErrors: Error[] = [];

beforeAll(async () => {
  const connectionString = await createMigratedDatabase();
  database = createDatabase(connectionString);
  boss = createBoss({ connectionString, onError: (error) => bossErrors.push(error) });
  await boss.start();
  await database.db.execute(sql`CREATE TABLE IF NOT EXISTS tx_probe (id text PRIMARY KEY)`);
});

afterAll(async () => {
  await boss.stop({ graceful: false });
  await database.close();
  expect(bossErrors).toEqual([]);
});

async function newQueue(): Promise<string> {
  const queue = `tx-test-${randomUUID()}`;
  await boss.createQueue(queue);
  return queue;
}

/** Reads through the pool, i.e. a different connection from any open transaction. */
async function jobsInQueue(queue: string): Promise<{ id: string; data: unknown }[]> {
  const result = await database.pool.query<{ id: string; data: unknown }>(
    'SELECT id, data FROM pgboss.job WHERE name = $1',
    [queue],
  );
  return result.rows;
}

async function probeExists(id: string): Promise<boolean> {
  const result = await database.pool.query('SELECT 1 FROM tx_probe WHERE id = $1', [id]);
  return result.rowCount === 1;
}

describe('enqueue() inside a business transaction', () => {
  it('rolls back the job together with the business change', async () => {
    const queue = await newQueue();
    const probeId = randomUUID();
    const failure = new Error('simulated failure after enqueue');

    await expect(
      database.db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO tx_probe (id) VALUES (${probeId})`);
        await enqueue(boss, tx, queue, { probeId });
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(await probeExists(probeId)).toBe(false);
    expect(await jobsInQueue(queue)).toEqual([]);
  });

  it('job is invisible to other connections until commit, then present and fetchable', async () => {
    const queue = await newQueue();
    const probeId = randomUUID();
    let visibleBeforeCommit: unknown[] | undefined;

    await database.db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO tx_probe (id) VALUES (${probeId})`);
      const jobId = await enqueue(boss, tx, queue, { probeId });
      expect(jobId).toEqual(expect.any(String));
      visibleBeforeCommit = await jobsInQueue(queue);
    });

    expect(visibleBeforeCommit).toEqual([]);
    expect(await probeExists(probeId)).toBe(true);
    expect((await jobsInQueue(queue)).map((job) => job.data)).toEqual([{ probeId }]);

    // A worker can claim exactly this job after commit (deterministic fetch, no polling loop).
    const fetched = await boss.fetch<{ probeId: string }>(queue);
    expect(fetched.map((job) => job.data)).toEqual([{ probeId }]);
  });

  it('control: a job sent outside the transaction survives the rollback (proves the rollback test can fail)', async () => {
    const queue = await newQueue();
    const probeId = randomUUID();

    await expect(
      database.db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO tx_probe (id) VALUES (${probeId})`);
        // eslint-disable-next-line no-restricted-syntax -- deliberate misuse: this is the bug enqueue() prevents
        await boss.send(queue, { probeId });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');

    expect(await probeExists(probeId)).toBe(false);
    expect(await jobsInQueue(queue)).toHaveLength(1); // orphaned job: the inconsistency the rollback test guards against
  });
});
