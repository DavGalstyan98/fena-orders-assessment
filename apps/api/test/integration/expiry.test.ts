/**
 * Order expiry: the transition itself, its races with payment, the sweeper, and the real
 * worker process (pg-boss) expiring orders with no HTTP request involved.
 */
import { randomUUID } from 'node:crypto';

import type { OrderDetail } from '@fena/contracts';
import pg from 'pg';
import { pino } from 'pino';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createBoss } from '../../src/jobs/boss.js';
import { enqueue } from '../../src/jobs/enqueue.js';
import { ORDER_EXPIRE_QUEUE, ORDER_SWEEP_QUEUE } from '../../src/jobs/queues.js';
import { startWorker } from '../../src/jobs/worker.js';
import { deleteOldIdempotencyKeys, sweepExpiredOrders } from '../../src/modules/orders/sweeper.js';
import { expireOrder } from '../../src/modules/orders/transitions.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { FakeMailer } from '../helpers/mailer.js';
import {
  ALICE,
  counters,
  couponState,
  makeOverdue,
  mug,
  orderRow,
  payOrder,
  placeOrder,
  stockOf,
  waitForLockWaiters,
} from '../helpers/orders.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

const pool = () => t.database.pool;
const sql = (text: string, values: unknown[] = []) => pool().query(text, values);
const expire = (orderId: string) => t.database.db.transaction((tx) => expireOrder(tx, orderId));
async function newOrder(body: Record<string, unknown>): Promise<OrderDetail> {
  const response = await placeOrder(t.app, body);
  expect(response.statusCode).toBe(201);
  return response.json<OrderDetail>();
}

/** Holds a FOR UPDATE lock on an order row from a side connection until released. */
async function withOrderLock<T>(
  orderId: string,
  body: (release: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const client = new pg.Client(t.databaseUrl);
  await client.connect();
  let open = true;
  const release = async () => {
    if (open) {
      open = false;
      await client.query('COMMIT');
    }
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    return await body(release);
  } finally {
    await release();
    await client.end();
  }
}

describe('expireOrder', () => {
  it('does nothing before the deadline', async () => {
    const order = await newOrder({ email: ALICE, items: mug(1) });
    expect(await expire(order.id)).toBe(false);
    expect((await orderRow(pool(), order.id)).payment_status).toBe('pending');
  });

  it('releases stock (including backorders) and the coupon, counts the abandonment, exactly once', async () => {
    const [desk, sleeve] = [await stockOf(pool(), 'prd_003'), await stockOf(pool(), 'prd_011')];
    const order = await newOrder({
      email: 'siobhan@example.com',
      items: [
        { productId: 'prd_003', quantity: 2 },
        { productId: 'prd_011', quantity: 5 },
      ],
      couponCode: 'ELEC15',
    });
    const before = await counters(pool(), 'cus_002');
    await makeOverdue(pool(), order.id);

    expect(await expire(order.id)).toBe(true);
    expect(await orderRow(pool(), order.id)).toEqual({
      order_status: 'cancelled',
      payment_status: 'expired',
      expired: true,
      stock_released: true,
      paid: false,
    });
    expect([await stockOf(pool(), 'prd_003'), await stockOf(pool(), 'prd_011')]).toEqual([
      desk,
      sleeve,
    ]);
    expect(await couponState(pool(), 'cus_002', 'ELEC15')).toEqual({
      status: 'available',
      order_id: null,
    });
    expect(await counters(pool(), 'cus_002')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });

    // Duplicate executions change nothing.
    expect(await expire(order.id)).toBe(false);
    expect(await expire(order.id)).toBe(false);
    expect([await stockOf(pool(), 'prd_003'), await stockOf(pool(), 'prd_011')]).toEqual([
      desk,
      sleeve,
    ]);
    expect(await counters(pool(), 'cus_002')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });

    // The released coupon can be used again.
    expect(
      (
        await placeOrder(t.app, {
          email: 'siobhan@example.com',
          items: [{ productId: 'prd_011', quantity: 1 }],
          couponCode: 'ELEC15',
        })
      ).statusCode,
    ).toBe(201);
  });

  it('never touches a paid order', async () => {
    const order = await newOrder({ email: 'charlie@example.com', items: mug(1) });
    await payOrder(t.app, order.id);
    const stock = await stockOf(pool(), 'prd_008');
    await sql(
      `UPDATE orders SET created_at = clock_timestamp() - interval '11 minutes', expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`,
      [order.id],
    );
    expect(await expire(order.id)).toBe(false);
    expect(await sweepExpiredOrders(t.database.db)).toBe(0);
    expect((await orderRow(pool(), order.id)).payment_status).toBe('paid');
    expect(await stockOf(pool(), 'prd_008')).toBe(stock);
  });

  it('rolls back completely if any step fails, and succeeds when retried', async () => {
    const stock = await stockOf(pool(), 'prd_004');
    const order = await newOrder({
      email: ALICE,
      items: [{ productId: 'prd_004', quantity: 3 }],
      couponCode: 'FURN20',
    });
    const before = await counters(pool(), 'cus_001');
    await makeOverdue(pool(), order.id);
    await sql(
      `CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$`,
    );
    await sql(
      `CREATE TRIGGER injected_fault BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION fail_once()`,
    );
    try {
      await expect(expire(order.id)).rejects.toThrow();
    } finally {
      await sql('DROP TRIGGER injected_fault ON customers');
      await sql('DROP FUNCTION fail_once()');
    }
    expect((await orderRow(pool(), order.id)).payment_status).toBe('pending');
    expect(await stockOf(pool(), 'prd_004')).toBe(stock - 3);
    expect(await couponState(pool(), 'cus_001', 'FURN20')).toEqual({
      status: 'reserved',
      order_id: order.id,
    });

    expect(await expire(order.id)).toBe(true);
    expect(await stockOf(pool(), 'prd_004')).toBe(stock);
    expect(await counters(pool(), 'cus_001')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
  });
});

describe('races', () => {
  it('job, sweeper and late payment all at once: one expiry, stock and counter changed once', async () => {
    const stock = await stockOf(pool(), 'prd_010');
    const order = await newOrder({
      email: 'ben@example.com',
      items: [{ productId: 'prd_010', quantity: 4 }],
    });
    const before = await counters(pool(), 'cus_003');
    await makeOverdue(pool(), order.id);

    const results = await Promise.all([
      expire(order.id),
      expire(order.id),
      expire(order.id),
      sweepExpiredOrders(t.database.db),
      payOrder(t.app, order.id),
      payOrder(t.app, order.id),
    ]);
    const [e1, e2, e3, swept, p1, p2] = results;
    // At most one of these did it (a late payment may also have expired it lazily).
    expect([e1, e2, e3, swept === 1].filter(Boolean).length).toBeLessThanOrEqual(1);
    expect((await orderRow(pool(), order.id)).payment_status).toBe('expired');
    expect([p1.statusCode, p2.statusCode]).toEqual([409, 409]);
    expect(await stockOf(pool(), 'prd_010')).toBe(stock);
    expect(await counters(pool(), 'cus_003')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
  });

  it.each([
    ['before the deadline: payment wins, expiry is a no-op', false, 'paid', 201],
    ['after the deadline: expiry wins, payment is rejected', true, 'expired', 409],
  ] as const)(
    'payment vs expiry, %s (forced interleaving)',
    async (_, overdue, outcome, payStatus) => {
      const order = await newOrder({ email: 'charlie@example.com', items: mug(1) });
      if (overdue) await makeOverdue(pool(), order.id);
      const before = await counters(pool(), 'cus_005');
      // Both block on the order row; which one gets it first must not matter.
      const [payResponse, expired] = await withOrderLock(order.id, async (release) => {
        const p = payOrder(t.app, order.id);
        await waitForLockWaiters(pool(), 1);
        const e = expire(order.id);
        await waitForLockWaiters(pool(), 2);
        await release();
        return Promise.all([p, e]);
      });
      expect(payResponse.statusCode).toBe(payStatus);
      if (!overdue) expect(expired).toBe(false); // (if overdue, a rejected payment may expire it itself)
      expect((await orderRow(pool(), order.id)).payment_status).toBe(outcome);
      expect(await counters(pool(), 'cus_005')).toEqual(
        overdue
          ? { ...before, abandoned: before.abandoned + 1 }
          : { ...before, completed: before.completed + 1 },
      );
    },
  );
});

describe('sweeper (recovery when expiry jobs are late or lost)', () => {
  it('expires every overdue order, skips rows locked by others and gets them next run', async () => {
    const overdue = await Promise.all(
      [1, 2, 3].map(() => newOrder({ email: 'dana.smith@example.com', items: mug(1) })),
    );
    const notDue = await newOrder({ email: 'dana.smith@example.com', items: mug(1) });
    for (const order of overdue) await makeOverdue(pool(), order.id);
    const [first, second, third] = overdue.map((o) => o.id) as [string, string, string];

    const sweptWhileLocked = await withOrderLock(first, () => sweepExpiredOrders(t.database.db));
    expect(sweptWhileLocked).toBe(2);
    expect((await orderRow(pool(), first)).payment_status).toBe('pending');
    expect(await sweepExpiredOrders(t.database.db)).toBe(1);
    for (const id of [first, second, third])
      expect((await orderRow(pool(), id)).payment_status).toBe('expired');
    expect((await orderRow(pool(), notDue.id)).payment_status).toBe('pending');
  });

  it('deletes idempotency keys older than 24 hours only', async () => {
    const [old, recent] = [randomUUID(), randomUUID()];
    await sql(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
       VALUES ('test', $1, repeat('0', 64), 201, '{}', now() - interval '25 hours'),
              ('test', $2, repeat('0', 64), 201, '{}', now() - interval '23 hours')`,
      [old, recent],
    );
    expect(await deleteOldIdempotencyKeys(t.database.db)).toBe(1);
    const left = await sql(`SELECT key FROM idempotency_keys WHERE scope = 'test'`);
    expect(left.rows).toEqual([{ key: recent }]);
  });
});

describe('worker process: automatic expiry with no HTTP request', () => {
  let worker: PgBoss | undefined;
  const workerErrors: Error[] = [];

  async function startTestWorker(): Promise<PgBoss> {
    const boss = createBoss({
      connectionString: t.databaseUrl,
      role: 'worker',
      onError: (e) => workerErrors.push(e),
    });
    await boss.start();
    await startWorker({
      db: t.database.db,
      boss,
      log: pino({ level: 'silent' }),
      mailer: new FakeMailer(),
      pollingIntervalSeconds: 0.5,
    });
    worker = boss;
    return boss;
  }
  async function stopWorker(): Promise<void> {
    await worker?.stop({ graceful: false });
    worker = undefined;
  }
  afterEach(stopWorker);

  /** Simulates the passing of 10 minutes for one order: its deadline and its job become due. */
  async function timePasses(orderId: string): Promise<void> {
    await makeOverdue(pool(), orderId);
    await sql(
      `UPDATE pgboss.job SET start_after = now() WHERE name = 'order.expire' AND data->>'orderId' = $1`,
      [orderId],
    );
  }
  const waitUntilExpired = (orderId: string) =>
    vi.waitFor(
      async () => {
        expect((await orderRow(pool(), orderId)).payment_status).toBe('expired');
      },
      {
        timeout: 15_000,
        interval: 100,
      },
    );

  it('the delayed job scheduled at creation expires the order', async () => {
    await startTestWorker();
    const stock = await stockOf(pool(), 'prd_007');
    const order = await newOrder({
      email: 'ben@example.com',
      items: [{ productId: 'prd_007', quantity: 2 }],
    });
    await timePasses(order.id);
    await waitUntilExpired(order.id);
    expect(await stockOf(pool(), 'prd_007')).toBe(stock);
    await vi.waitFor(async () => {
      const job = await sql(
        `SELECT state FROM pgboss.job WHERE name = 'order.expire' AND data->>'orderId' = $1`,
        [order.id],
      );
      expect(job.rows).toEqual([{ state: 'completed' }]);
    });
    expect(workerErrors).toEqual([]);
  });

  it('a job that becomes due while the worker is down runs after a restart; duplicates are harmless', async () => {
    await startTestWorker();
    await stopWorker(); // worker "crashes"
    const order = await newOrder({ email: 'ben@example.com', items: mug(2) });
    const before = await counters(pool(), 'cus_003');
    await timePasses(order.id);
    // A duplicate job for the same order (e.g. a retry after a crash mid-job).
    await t.database.db.transaction((tx) =>
      enqueue(t.boss, tx, ORDER_EXPIRE_QUEUE, { orderId: order.id }),
    );

    await startTestWorker();
    await waitUntilExpired(order.id);
    await vi.waitFor(async () => {
      const jobs = await sql(
        `SELECT state FROM pgboss.job WHERE name = 'order.expire' AND data->>'orderId' = $1`,
        [order.id],
      );
      expect(jobs.rows).toEqual([{ state: 'completed' }, { state: 'completed' }]);
    });
    expect(await counters(pool(), 'cus_003')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
  });

  it('a lost job is recovered by the scheduled sweep', async () => {
    const boss = await startTestWorker();
    const schedules = await boss.getSchedules();
    expect(schedules.map((s) => [s.name, s.cron]).sort()).toEqual([
      ['idempotency.cleanup', '0 * * * *'],
      ['orders.sweep-expired', '* * * * *'],
    ]);

    const order = await newOrder({ email: 'ben@example.com', items: mug(1) });
    await makeOverdue(pool(), order.id);
    await sql(`DELETE FROM pgboss.job WHERE name = 'order.expire' AND data->>'orderId' = $1`, [
      order.id,
    ]);
    // What the cron schedule produces every minute, without waiting for the minute.
    await t.database.db.transaction((tx) => enqueue(t.boss, tx, ORDER_SWEEP_QUEUE, {}));
    await waitUntilExpired(order.id);
  });
});
