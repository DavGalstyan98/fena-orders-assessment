/**
 * Concurrency and idempotency of order creation, against real PostgreSQL through the real HTTP
 * stack. "Forced interleaving" tests hold a row lock from a side connection and wait (by polling
 * pg_stat_activity, never by sleeping) until requests are blocked at a known point.
 */
import { randomUUID } from 'node:crypto';

import type { OrderDetail } from '@fena/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestApp, type TestApp } from '../helpers/app.js';
import {
  ALICE,
  couponState,
  mug,
  persistedState,
  placeOrder,
  stockOf,
  waitForLockWaiters,
} from '../helpers/orders.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

const sql = (text: string, values: unknown[] = []) => t.database.pool.query(text, values);
const order = (body: Record<string, unknown>, key?: string) => placeOrder(t.app, body, key);
const statuses = (responses: { statusCode: number }[]) =>
  responses.map((r) => r.statusCode).sort((a, b) => a - b);

/** Runs `body` while a side connection holds FOR UPDATE locks on the given products. */
async function withProductLock<T>(
  productIds: string[],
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
    await client.query('SELECT id FROM products WHERE id = ANY($1) ORDER BY id FOR UPDATE', [
      productIds,
    ]);
    return await body(release);
  } finally {
    await release();
    await client.end();
  }
}

describe('stock under concurrency', () => {
  it('sells the last unit exactly once to 10 simultaneous buyers', async () => {
    expect(await stockOf(t.database.pool, 'prd_002')).toBe(1);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        order({ email: ALICE, items: [{ productId: 'prd_002', quantity: 1 }] }),
      ),
    );
    expect(statuses(responses)).toEqual([201, ...Array<number>(9).fill(409)]);
    for (const r of responses.filter((x) => x.statusCode === 409)) {
      expect(r.json()).toMatchObject({
        code: 'INSUFFICIENT_STOCK',
        details: { items: [{ productId: 'prd_002', available: 0 }] },
      });
    }
    expect(await stockOf(t.database.pool, 'prd_002')).toBe(0);
    const lines = await sql(
      `SELECT sum(quantity)::int AS sold FROM order_lines WHERE product_id = 'prd_002'`,
    );
    expect(lines.rows[0]).toEqual({ sold: 1 });
  });

  it('never deadlocks when concurrent orders list shared products in opposite order', async () => {
    const [shelves, adapters] = [
      await stockOf(t.database.pool, 'prd_004'),
      await stockOf(t.database.pool, 'prd_010'),
    ];
    const forward = [
      { productId: 'prd_004', quantity: 1 },
      { productId: 'prd_010', quantity: 1 },
    ];
    const backward = [...forward].reverse();
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        order({ email: 'charlie@example.com', items: i % 2 ? forward : backward }),
      ),
    );
    // A deadlock would surface as a 500 (40P01) for one of the requests.
    expect(statuses(responses)).toEqual(Array<number>(20).fill(201));
    expect(await stockOf(t.database.pool, 'prd_004')).toBe(shelves - 20);
    expect(await stockOf(t.database.pool, 'prd_010')).toBe(adapters - 20);
  });

  it('a buyer blocked behind another order re-checks stock after it commits (forced interleaving)', async () => {
    await sql(`UPDATE products SET in_stock = 2 WHERE id = 'prd_001'`);
    const table = [{ productId: 'prd_001', quantity: 2 }];
    const [first, second] = await withProductLock(['prd_001'], async (release) => {
      const a = order({ email: ALICE, items: table });
      await waitForLockWaiters(t.database.pool, 1);
      const b = order({ email: 'charlie@example.com', items: table });
      await waitForLockWaiters(t.database.pool, 2);
      await release();
      return Promise.all([a, b]);
    });
    expect(statuses([first, second])).toEqual([201, 409]);
    expect(await stockOf(t.database.pool, 'prd_001')).toBe(0);
  });
});

describe('coupon reservation under concurrency', () => {
  it('reserves a coupon for exactly one of 8 simultaneous orders', async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        order({ email: 'siobhan@example.com', items: mug(1), couponCode: 'HALF12' }),
      ),
    );
    expect(statuses(responses)).toEqual([201, ...Array<number>(7).fill(409)]);
    const winner = responses.find((r) => r.statusCode === 201)?.json<OrderDetail>();
    expect(await couponState(t.database.pool, 'cus_002', 'HALF12')).toEqual({
      status: 'reserved',
      order_id: winner?.id,
    });
    for (const r of responses.filter((x) => x.statusCode === 409)) {
      expect(r.json()).toMatchObject({ code: 'COUPON_IN_USE', details: { orderId: winner?.id } });
    }
    const discounted = await sql(
      `SELECT count(*)::int AS n FROM orders WHERE coupon_code = 'HALF12'`,
    );
    expect(discounted.rows[0]).toEqual({ n: 1 });
  });

  it('the second order waits on the coupon lock and then sees it reserved (forced interleaving)', async () => {
    // A takes the coupon lock, then blocks on the mug row held by the side connection.
    // B then blocks on the coupon lock held by A. Releasing the mug lets A commit first.
    const body = { email: ALICE, items: mug(1), couponCode: 'WELCOME10' };
    const [a, b] = await withProductLock(['prd_008'], async (release) => {
      const first = order(body);
      await waitForLockWaiters(t.database.pool, 1);
      const second = order(body);
      await waitForLockWaiters(t.database.pool, 2);
      await release();
      return Promise.all([first, second]);
    });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(409);
    expect(b.json()).toMatchObject({
      code: 'COUPON_IN_USE',
      details: { orderId: a.json<OrderDetail>().id },
    });
  });
});

describe('idempotency (IDM)', () => {
  const body = { email: 'ben@example.com', items: [{ productId: 'prd_005', quantity: 1 }] };

  it('replays the stored response for a sequential retry, with one effect', async () => {
    const key = randomUUID();
    const stock = await stockOf(t.database.pool, 'prd_005');
    const first = await order(body, key);
    const before = await persistedState(t.database.pool);
    // Same intent, different JSON key order and email case: still the same request.
    const second = await order({ items: body.items, email: ' BEN@example.com' }, key);

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await persistedState(t.database.pool)).toEqual(before);
    expect(await stockOf(t.database.pool, 'prd_005')).toBe(stock - 1);
  });

  it('applies concurrent duplicates once and gives all of them the same response', async () => {
    const key = randomUUID();
    const ordersBefore = await sql('SELECT count(*)::int AS n FROM orders');
    const responses = await Promise.all(Array.from({ length: 6 }, () => order(body, key)));

    expect(statuses(responses)).toEqual(Array<number>(6).fill(201));
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === undefined)).toHaveLength(1);
    const bodies = new Set(responses.map((r) => r.body));
    expect(bodies.size).toBe(1);
    const ordersAfter = await sql('SELECT count(*)::int AS n FROM orders');
    expect((ordersAfter.rows[0] as { n: number }).n).toBe(
      (ordersBefore.rows[0] as { n: number }).n + 1,
    );
    const jobs = await sql(
      `SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'order.expire' AND data->>'orderId' = $1`,
      [responses[0]?.json<OrderDetail>().id],
    );
    expect(jobs.rows[0]).toEqual({ n: 1 });
  });

  it('rejects reuse of a key with a different body and changes nothing', async () => {
    const key = randomUUID();
    await order(body, key);
    const before = await persistedState(t.database.pool);
    const reused = await order({ ...body, items: [{ productId: 'prd_005', quantity: 2 }] }, key);
    expect(reused.statusCode).toBe(422);
    expect(reused.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await persistedState(t.database.pool)).toEqual(before);
  });

  it('does not store business rejections: a retry after the cause is fixed succeeds', async () => {
    const key = randomUUID();
    const chair = { email: ALICE, items: [{ productId: 'prd_002', quantity: 1 }] }; // sold out above
    const rejected = await order(chair, key);
    expect(rejected.statusCode).toBe(409);
    await sql(`UPDATE products SET in_stock = 1 WHERE id = 'prd_002'`);
    const retried = await order(chair, key);
    expect(retried.statusCode).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
  });

  it('a duplicate that waits on an in-flight first request replays its result (forced interleaving)', async () => {
    const key = randomUUID();
    const lamp = { email: 'charlie@example.com', items: [{ productId: 'prd_004', quantity: 1 }] };
    const [a, b] = await withProductLock(['prd_004'], async (release) => {
      const first = order(lamp, key); // holds the key, blocks on the product
      await waitForLockWaiters(t.database.pool, 1);
      const second = order(lamp, key); // blocks on the key
      await waitForLockWaiters(t.database.pool, 2);
      await release();
      return Promise.all([first, second]);
    });
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(a.headers['idempotent-replayed']).toBeUndefined();
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json()).toEqual(a.json());
  });

  it('treats the same key as independent across scopes (one key per intent)', async () => {
    const key = randomUUID();
    await sql(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body)
               VALUES ('POST /api/orders/x/payment-attempts', $1, repeat('0', 64), 201, '{}'::jsonb)`,
      [key],
    );
    const created = await order(body, key);
    expect(created.statusCode).toBe(201);
    expect(created.headers['idempotent-replayed']).toBeUndefined();
  });
});
