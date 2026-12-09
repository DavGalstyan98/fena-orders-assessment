import { randomUUID } from 'node:crypto';

import type { OrderDetail, PaymentAttemptResponse } from '@fena/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestApp, type TestApp } from '../helpers/app.js';
import {
  ALICE,
  counters,
  couponState,
  jobCount,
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
const pay = (id: string, body?: Record<string, unknown>, key?: string) =>
  payOrder(t.app, id, body, key);
async function newOrder(body: Record<string, unknown>): Promise<OrderDetail> {
  const response = await placeOrder(t.app, body);
  expect(response.statusCode).toBe(201);
  return response.json<OrderDetail>();
}

describe('successful payment', () => {
  it('confirms the order, consumes the coupon, counts the purchase and schedules the email, atomically', async () => {
    const order = await newOrder({ email: ALICE, items: mug(), couponCode: 'WELCOME10' });
    const before = await counters(pool(), 'cus_001');
    const stock = await stockOf(pool(), 'prd_008');

    const response = await pay(order.id);
    expect(response.statusCode).toBe(201);
    const body = response.json<PaymentAttemptResponse>();
    expect(body.attempt).toMatchObject({
      outcome: 'succeeded',
      failureReason: null,
      amountMinor: 1079,
    });
    expect(body.order).toMatchObject({
      orderStatus: 'confirmed',
      paymentStatus: 'paid',
      availableActions: ['requestRefund'],
      confirmationEmail: { status: 'pending', sentAt: null },
      paymentAttempts: [body.attempt],
    });
    expect(body.order.paidAt).not.toBeNull();

    expect(await couponState(pool(), 'cus_001', 'WELCOME10')).toEqual({
      status: 'consumed',
      order_id: order.id,
    });
    expect(await counters(pool(), 'cus_001')).toEqual({
      ...before,
      completed: before.completed + 1,
    });
    expect(await stockOf(pool(), 'prd_008')).toBe(stock); // stock was reserved at creation
    const notification = await sql(
      `SELECT id FROM notifications WHERE order_id = $1 AND type = 'order_confirmation'`,
      [order.id],
    );
    expect(notification.rows).toHaveLength(1);
    expect(
      await jobCount(
        pool(),
        'email.send',
        'notificationId',
        (notification.rows[0] as { id: string }).id,
      ),
    ).toBe(1);

    // Paying again: rejected, nothing changes.
    const again = await pay(order.id);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'ORDER_ALREADY_PAID' });
    expect(await counters(pool(), 'cus_001')).toEqual({
      ...before,
      completed: before.completed + 1,
    });
  });

  it('pays a zero-total order like any other', async () => {
    const order = await newOrder({
      email: 'aoife@example.com',
      items: mug(1),
      couponCode: 'FREE100',
    });
    expect(order.totals.totalMinor).toBe(0);
    const response = await pay(order.id);
    expect(response.statusCode).toBe(201);
    expect(response.json<PaymentAttemptResponse>()).toMatchObject({
      attempt: { outcome: 'succeeded', amountMinor: 0 },
      order: { paymentStatus: 'paid' },
    });
    expect(await couponState(pool(), 'cus_004', 'FREE100')).toMatchObject({ status: 'consumed' });
  });

  it('honours a coupon that was marked expired while reserved', async () => {
    const order = await newOrder({
      email: 'siobhan@example.com',
      items: mug(1),
      couponCode: 'HALF12',
    });
    await sql(
      `UPDATE customer_coupons SET expired = true WHERE customer_id = 'cus_002' AND code = 'HALF12'`,
    );
    const response = await pay(order.id);
    expect(response.statusCode).toBe(201);
    expect(response.json<PaymentAttemptResponse>().order.totals).toEqual(order.totals);
  });
});

describe('failed payments and retries', () => {
  it('keeps the order payable after failures; a later success completes it once', async () => {
    const order = await newOrder({ email: 'charlie@example.com', items: mug(2) });
    const before = await counters(pool(), 'cus_005');

    const declined = await pay(order.id, { outcome: 'failed' });
    expect(declined.statusCode).toBe(201);
    expect(declined.json<PaymentAttemptResponse>()).toMatchObject({
      attempt: { outcome: 'failed', failureReason: 'card_declined' },
      order: {
        orderStatus: 'awaiting_payment',
        paymentStatus: 'failed',
        availableActions: ['pay'],
        paidAt: null,
      },
    });
    const funds = await pay(order.id, { outcome: 'failed', failureReason: 'insufficient_funds' });
    expect(funds.json<PaymentAttemptResponse>().attempt.failureReason).toBe('insufficient_funds');
    expect(await counters(pool(), 'cus_005')).toEqual(before);

    const success = await pay(order.id);
    const body = success.json<PaymentAttemptResponse>();
    expect(body.order.paymentStatus).toBe('paid');
    expect(body.order.paymentAttempts.map((a) => a.outcome)).toEqual([
      'failed',
      'failed',
      'succeeded',
    ]);
    expect(await counters(pool(), 'cus_005')).toEqual({
      ...before,
      completed: before.completed + 1,
    });
    const notifications = await sql(
      'SELECT count(*)::int AS n FROM notifications WHERE order_id = $1',
      [order.id],
    );
    expect(notifications.rows[0]).toEqual({ n: 1 });
  });
});

describe('deadline', () => {
  it('rejects payment after the deadline even if the worker never ran, and expires the order then', async () => {
    const stock = await stockOf(pool(), 'prd_004');
    const order = await newOrder({
      email: ALICE,
      items: [{ productId: 'prd_004', quantity: 2 }],
      couponCode: 'FURN20',
    });
    const before = await counters(pool(), 'cus_001');
    await makeOverdue(pool(), order.id);

    const response = await pay(order.id);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'ORDER_EXPIRED' });
    expect(await orderRow(pool(), order.id)).toEqual({
      order_status: 'cancelled',
      payment_status: 'expired',
      expired: true,
      stock_released: true,
      paid: false,
    });
    expect(await stockOf(pool(), 'prd_004')).toBe(stock);
    expect(await couponState(pool(), 'cus_001', 'FURN20')).toEqual({
      status: 'available',
      order_id: null,
    });
    expect(await counters(pool(), 'cus_001')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
    const attempts = await sql(
      'SELECT count(*)::int AS n FROM payment_attempts WHERE order_id = $1',
      [order.id],
    );
    expect(attempts.rows[0]).toEqual({ n: 0 });

    // Later attempts get the same answer and change nothing.
    expect((await pay(order.id)).json()).toMatchObject({ code: 'ORDER_EXPIRED' });
    expect(await counters(pool(), 'cus_001')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
  });

  it('rejects payment when the deadline is reached exactly at the moment of the request', async () => {
    const order = await newOrder({ email: ALICE, items: mug(1) });
    // The deadline becomes "now" on the database clock; payment compares with a later clock read.
    await sql(`UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1`, [order.id]);
    const response = await pay(order.id);
    expect(response.json()).toMatchObject({ code: 'ORDER_EXPIRED' });
    expect((await orderRow(pool(), order.id)).payment_status).toBe('expired');
  });

  it('rejects a payment that started before the deadline but reaches the order after it', async () => {
    const order = await newOrder({ email: ALICE, items: mug(1) });
    // A side transaction holds the order row. The payment request starts (its transaction clock
    // now reads "before the deadline") and blocks. The deadline then passes, and only after that
    // does the payment get the row. It must be judged by the time it actually decides.
    const side = new pg.Client(t.databaseUrl);
    await side.connect();
    try {
      await side.query('BEGIN');
      await side.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
      const payment = pay(order.id);
      await waitForLockWaiters(pool(), 1);
      await side.query('UPDATE orders SET expires_at = clock_timestamp() WHERE id = $1', [
        order.id,
      ]);
      await side.query('COMMIT');
      const response = await payment;
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'ORDER_EXPIRED' });
    } finally {
      await side.end();
    }
    expect((await orderRow(pool(), order.id)).payment_status).toBe('expired');
  });

  it('rejects a payment on a refunded order', async () => {
    const order = await newOrder({ email: 'ben@example.com', items: mug(1) });
    await pay(order.id);
    await sql(
      `UPDATE orders SET order_status = 'refunded', payment_status = 'refunded', refunded_at = now() WHERE id = $1`,
      [order.id],
    );
    expect((await pay(order.id)).json()).toMatchObject({ code: 'ORDER_REFUNDED' });
  });
});

describe('concurrency', () => {
  it('accepts exactly one of 6 simultaneous successful payments', async () => {
    const order = await newOrder({ email: 'charlie@example.com', items: mug(1) });
    const before = await counters(pool(), 'cus_005');
    const responses = await Promise.all(Array.from({ length: 6 }, () => pay(order.id)));
    expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    for (const r of responses.filter((x) => x.statusCode === 409)) {
      expect(r.json()).toMatchObject({ code: 'ORDER_ALREADY_PAID' });
    }
    const attempts = await sql(`SELECT outcome FROM payment_attempts WHERE order_id = $1`, [
      order.id,
    ]);
    expect(attempts.rows).toEqual([{ outcome: 'succeeded' }]);
    expect(await counters(pool(), 'cus_005')).toEqual({
      ...before,
      completed: before.completed + 1,
    });
    const notifications = await sql(
      'SELECT count(*)::int AS n FROM notifications WHERE order_id = $1',
      [order.id],
    );
    expect(notifications.rows[0]).toEqual({ n: 1 });
  });
});

describe('idempotency of payments', () => {
  it('replays a duplicate request with the original attempt but the current order state', async () => {
    const order = await newOrder({ email: 'charlie@example.com', items: mug(1) });
    const key = randomUUID();
    const declined = await pay(order.id, { outcome: 'failed' }, key);
    const success = await pay(order.id);
    expect(success.statusCode).toBe(201);

    const replay = await pay(order.id, { outcome: 'failed' }, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const body = replay.json<PaymentAttemptResponse>();
    expect(body.attempt).toEqual(declined.json<PaymentAttemptResponse>().attempt);
    // Not the "failed" status stored at the time: the order is paid now.
    expect(body.order.paymentStatus).toBe('paid');
    const attempts = await sql(
      'SELECT count(*)::int AS n FROM payment_attempts WHERE order_id = $1',
      [order.id],
    );
    expect(attempts.rows[0]).toEqual({ n: 2 });

    // The same applies to replaying order creation.
    const createKey = randomUUID();
    const body2 = { email: 'charlie@example.com', items: mug(2) };
    const created = (await placeOrder(t.app, body2, createKey)).json<OrderDetail>();
    await pay(created.id);
    const createReplay = await placeOrder(t.app, body2, createKey);
    expect(createReplay.headers['idempotent-replayed']).toBe('true');
    expect(createReplay.json<OrderDetail>()).toMatchObject({
      id: created.id,
      paymentStatus: 'paid',
    });
  });

  it('applies simultaneous duplicates once; rejects the key with a different body', async () => {
    const order = await newOrder({ email: 'ben@example.com', items: mug(1) });
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => pay(order.id, undefined, key)),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array<number>(5).fill(201));
    expect(new Set(responses.map((r) => r.json<PaymentAttemptResponse>().attempt.id)).size).toBe(1);
    const attempts = await sql(
      'SELECT count(*)::int AS n FROM payment_attempts WHERE order_id = $1',
      [order.id],
    );
    expect(attempts.rows[0]).toEqual({ n: 1 });

    const reused = await pay(order.id, { outcome: 'failed' }, key);
    expect(reused.statusCode).toBe(422);
    expect(reused.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });
});

describe('rollback', () => {
  it('a failure while scheduling the email undoes the whole payment; a retry succeeds', async () => {
    const order = await newOrder({
      email: 'dana.smith@example.com',
      items: [{ productId: 'prd_005', quantity: 1 }],
      couponCode: 'ELEC5',
    });
    const before = await counters(pool(), 'cus_006');
    await sql(
      `CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$`,
    );
    await sql(
      `CREATE TRIGGER injected_fault BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION fail_once()`,
    );
    const key = randomUUID();
    try {
      const failed = await pay(order.id, undefined, key);
      expect(failed.statusCode).toBe(500);
    } finally {
      await sql('DROP TRIGGER injected_fault ON notifications');
      await sql('DROP FUNCTION fail_once()');
    }
    expect(await orderRow(pool(), order.id)).toMatchObject({
      payment_status: 'pending',
      paid: false,
    });
    expect(await couponState(pool(), 'cus_006', 'ELEC5')).toEqual({
      status: 'reserved',
      order_id: order.id,
    });
    expect(await counters(pool(), 'cus_006')).toEqual(before);
    const attempts = await sql(
      'SELECT count(*)::int AS n FROM payment_attempts WHERE order_id = $1',
      [order.id],
    );
    expect(attempts.rows[0]).toEqual({ n: 0 });

    const retried = await pay(order.id, undefined, key);
    expect(retried.statusCode).toBe(201);
    expect(retried.headers['idempotent-replayed']).toBeUndefined();
    expect(await couponState(pool(), 'cus_006', 'ELEC5')).toMatchObject({ status: 'consumed' });
  });
});

describe('validation', () => {
  it('rejects a missing key, an unknown order and an invalid outcome', async () => {
    const order = await newOrder({ email: ALICE, items: mug(1) });
    const noKey = await t.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/payment-attempts`,
      payload: { outcome: 'succeeded' },
    });
    expect(noKey.statusCode).toBe(400);
    const unknown = await pay(randomUUID());
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: 'ORDER_NOT_FOUND' });
    expect((await pay(order.id, { outcome: 'maybe' })).statusCode).toBe(400);
    expect((await pay(order.id, { outcome: 'succeeded', amountMinor: 1 })).statusCode).toBe(400);
    expect((await orderRow(pool(), order.id)).payment_status).toBe('pending');
  });
});
