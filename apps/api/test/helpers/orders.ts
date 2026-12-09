import { randomUUID } from 'node:crypto';

import type { QuoteRequest } from '@fena/contracts';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

export const ALICE = 'alice@example.com';
export const mug = (quantity = 3) => [{ productId: 'prd_008', quantity }];

export function placeOrder(
  app: FastifyInstance,
  body: QuoteRequest | Record<string, unknown>,
  key: string = randomUUID(),
) {
  return app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { 'idempotency-key': key },
    payload: body,
  });
}

/** Every row order creation may write. Used to prove that a failed request wrote nothing. */
export async function persistedState(pool: pg.Pool): Promise<unknown> {
  const result = await pool.query(`
    SELECT
      (SELECT json_agg(p ORDER BY id) FROM (SELECT id, in_stock FROM products) p) AS stock,
      (SELECT json_agg(c ORDER BY id) FROM (SELECT id, status, order_id FROM customer_coupons) c) AS coupons,
      (SELECT json_agg(u ORDER BY id) FROM (SELECT id, completed_orders_count, abandoned_orders_count FROM customers) u) AS counters,
      (SELECT count(*)::int FROM orders) AS orders,
      (SELECT count(*)::int FROM order_lines) AS lines,
      (SELECT count(*)::int FROM idempotency_keys) AS keys,
      (SELECT count(*)::int FROM pgboss.job WHERE name = 'order.expire') AS jobs`);
  return result.rows[0];
}

export async function stockOf(pool: pg.Pool, productId: string): Promise<number> {
  const result = await pool.query<{ in_stock: number }>(
    'SELECT in_stock FROM products WHERE id = $1',
    [productId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`no product ${productId}`);
  return row.in_stock;
}

export async function couponState(
  pool: pg.Pool,
  customerId: string,
  code: string,
): Promise<{ status: string; order_id: string | null }> {
  const result = await pool.query<{ status: string; order_id: string | null }>(
    'SELECT status, order_id FROM customer_coupons WHERE customer_id = $1 AND code = $2',
    [customerId, code],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`no coupon ${code}`);
  return row;
}

/**
 * Waits (by polling the database, not by sleeping a fixed time) until `count` sessions of this
 * database are blocked on a lock. Used to force a specific interleaving of concurrent requests.
 */
export async function waitForLockWaiters(pool: pg.Pool, count: number): Promise<void> {
  for (;;) {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((result.rows[0]?.n ?? 0) >= count) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function payOrder(
  app: FastifyInstance,
  orderId: string,
  body: Record<string, unknown> = { outcome: 'succeeded' },
  key: string = randomUUID(),
) {
  return app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/payment-attempts`,
    headers: { 'idempotency-key': key },
    payload: body,
  });
}

/** Moves an order's deadline into the past, as if 11 minutes had passed since creation. */
export async function makeOverdue(pool: pg.Pool, orderId: string): Promise<void> {
  await pool.query(
    `UPDATE orders SET created_at = clock_timestamp() - interval '11 minutes',
                       expires_at = clock_timestamp() - interval '1 minute'
     WHERE id = $1`,
    [orderId],
  );
}

export interface OrderRow {
  order_status: string;
  payment_status: string;
  expired: boolean;
  stock_released: boolean;
  paid: boolean;
}

export async function orderRow(pool: pg.Pool, orderId: string): Promise<OrderRow> {
  const result = await pool.query<OrderRow>(
    `SELECT order_status, payment_status, expired_at IS NOT NULL AS expired,
            stock_released_at IS NOT NULL AS stock_released, paid_at IS NOT NULL AS paid
     FROM orders WHERE id = $1`,
    [orderId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`no order ${orderId}`);
  return row;
}

export async function counters(
  pool: pg.Pool,
  customerId: string,
): Promise<{ completed: number; abandoned: number }> {
  const result = await pool.query<{ completed: number; abandoned: number }>(
    `SELECT completed_orders_count AS completed, abandoned_orders_count AS abandoned
     FROM customers WHERE id = $1`,
    [customerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`no customer ${customerId}`);
  return row;
}

export async function jobCount(
  pool: pg.Pool,
  queue: string,
  field: string,
  value: string,
): Promise<number> {
  const result = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND data->>$2 = $3`,
    [queue, field, value],
  );
  return result.rows[0]?.n ?? 0;
}
