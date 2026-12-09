/** Full refunds against real PostgreSQL: request rules, idempotency, concurrency, provider failures. */
import { randomUUID } from 'node:crypto';

import type { OrderDetail, RefundResponse } from '@fena/contracts';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createBoss } from '../../src/jobs/boss.js';
import { REFUND_PROCESS_QUEUE } from '../../src/jobs/queues.js';
import { startWorker } from '../../src/jobs/worker.js';
import { processRefund, resolveExhaustedRefund } from '../../src/modules/refunds/refunds.js';
import {
  createSimulatedRefundProvider,
  type ProviderDecision,
  ProviderUnavailableError,
  type RefundProvider,
} from '../../src/modules/refunds/simulated-provider.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { FakeMailer } from '../helpers/mailer.js';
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
}, 120_000);
afterAll(() => t.close());

const log = pino({ level: 'silent' });
const pool = () => t.database.pool;
const sql = (text: string, values: unknown[] = []) => pool().query(text, values);

const requestRefund = (orderId: string, key: string = randomUUID(), payload: unknown = {}) =>
  t.app.inject({
    method: 'POST',
    url: `/api/orders/${orderId}/refunds`,
    headers: { 'idempotency-key': key },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function paidOrder(
  body: Record<string, unknown> = { email: 'charlie@example.com', items: mug(2) },
) {
  const created = await placeOrder(t.app, body);
  expect(created.statusCode).toBe(201);
  const order = created.json<OrderDetail>();
  expect((await payOrder(t.app, order.id)).statusCode).toBe(201);
  return order;
}
async function refundRows(orderId: string) {
  const r = await sql(
    `SELECT id, status, amount_minor::int AS amount, failure_reason, attempts FROM refunds
     WHERE order_id = $1 ORDER BY created_at`,
    [orderId],
  );
  return r.rows as {
    id: string;
    status: string;
    amount: number;
    failure_reason: string | null;
    attempts: number;
  }[];
}
async function providerRecords(refundId: string) {
  const r = await sql(`SELECT outcome FROM fake_provider_refunds WHERE refund_id = $1`, [refundId]);
  return r.rows as { outcome: string }[];
}
const detail = async (id: string) =>
  (await t.app.inject({ method: 'GET', url: `/api/orders/${id}` })).json<OrderDetail>();

/** Simulated provider whose decisions are scripted per call; counts decisions (= money decisions). */
function scriptedProvider(...decisions: ProviderDecision[]) {
  const calls = { decisions: 0 };
  const provider = createSimulatedRefundProvider(t.database.db, () => {
    calls.decisions += 1;
    return decisions.shift() ?? 'succeed';
  });
  return { provider, calls };
}
async function requested(order: { id: string }) {
  const response = await requestRefund(order.id);
  expect(response.statusCode).toBe(202);
  return response.json<RefundResponse>().refund.id;
}

describe('requesting a refund', () => {
  it('refunds the full paid total from the order snapshot, not current prices or client input', async () => {
    const order = await paidOrder();
    await sql(`UPDATE products SET price_gbp_minor = 1 WHERE id = 'prd_008'`);
    try {
      const response = await requestRefund(order.id);
      expect(response.statusCode).toBe(202);
      const body = response.json<RefundResponse>();
      expect(body.refund).toMatchObject({
        status: 'requested',
        amountMinor: order.totals.totalMinor,
        failureReason: null,
        completedAt: null,
      });
      expect(body.order).toMatchObject({
        orderStatus: 'confirmed',
        paymentStatus: 'paid',
        availableActions: [],
        refund: { id: body.refund.id, status: 'requested' },
      });
      expect(await jobCount(pool(), REFUND_PROCESS_QUEUE, 'refundId', body.refund.id)).toBe(1);
    } finally {
      await sql(`UPDATE products SET price_gbp_minor = 333 WHERE id = 'prd_008'`);
    }
  });

  it('rejects any amount (or other field) from the client', async () => {
    const order = await paidOrder();
    const response = await requestRefund(order.id, randomUUID(), { amountMinor: 1 });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await refundRows(order.id)).toEqual([]);
    // A request without any body is fine.
    expect((await requestRefund(order.id, randomUUID(), undefined)).statusCode).toBe(202);
  });

  it('only a paid order can be refunded: unpaid, failed-payment and expired orders get 409 ORDER_NOT_PAID', async () => {
    const pending = (
      await placeOrder(t.app, { email: 'ben@example.com', items: mug(1) })
    ).json<OrderDetail>();
    const failed = (
      await placeOrder(t.app, { email: 'ben@example.com', items: mug(1) })
    ).json<OrderDetail>();
    await payOrder(t.app, failed.id, { outcome: 'failed' });
    const expired = (
      await placeOrder(t.app, { email: 'ben@example.com', items: mug(1) })
    ).json<OrderDetail>();
    await makeOverdue(pool(), expired.id);
    await payOrder(t.app, expired.id); // rejected, and expires it
    expect((await orderRow(pool(), expired.id)).payment_status).toBe('expired');

    for (const order of [pending, failed, expired]) {
      const response = await requestRefund(order.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'ORDER_NOT_PAID' });
      expect(await refundRows(order.id)).toEqual([]);
    }
    expect((await requestRefund(randomUUID())).statusCode).toBe(404);
  });

  it('rolls back completely if any part of the request fails, and the same key can then be retried', async () => {
    const order = await paidOrder();
    await sql(`CREATE SEQUENCE refund_fault`);
    await sql(`CREATE FUNCTION fail_refund_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF nextval('refund_fault') = 1 THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`);
    // Fails after the refund row exists, when the job is enqueued in the same transaction.
    await sql(`CREATE TRIGGER fail_refund_once BEFORE INSERT ON pgboss.job FOR EACH ROW
      WHEN (NEW.name = 'refund.process') EXECUTE FUNCTION fail_refund_once()`);
    const key = randomUUID();
    try {
      expect((await requestRefund(order.id, key)).statusCode).toBe(500);
      expect(await refundRows(order.id)).toEqual([]);
      const retry = await requestRefund(order.id, key);
      expect(retry.statusCode).toBe(202);
      expect(retry.headers['idempotent-replayed']).toBeUndefined();
    } finally {
      await sql('DROP TRIGGER fail_refund_once ON pgboss.job');
      await sql('DROP FUNCTION fail_refund_once()');
      await sql('DROP SEQUENCE refund_fault');
    }
    expect(await refundRows(order.id)).toHaveLength(1);
  });
});

describe('idempotency and concurrency', () => {
  it('replays the same key (sequentially and concurrently) as one refund', async () => {
    const order = await paidOrder();
    const key = randomUUID();
    const [a, b] = await Promise.all([requestRefund(order.id, key), requestRefund(order.id, key)]);
    const again = await requestRefund(order.id, key);
    for (const r of [a, b, again]) expect(r.statusCode).toBe(202);
    const ids = new Set([a, b, again].map((r) => r.json<RefundResponse>().refund.id));
    expect(ids.size).toBe(1);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await refundRows(order.id)).toHaveLength(1);
    expect(await jobCount(pool(), REFUND_PROCESS_QUEUE, 'refundId', [...ids][0] ?? '')).toBe(1);
  });

  it('concurrent requests with different keys create exactly one refund (forced interleaving)', async () => {
    const order = await paidOrder();
    const side = new pg.Client(t.databaseUrl);
    await side.connect();
    let responses;
    try {
      await side.query('BEGIN');
      await side.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
      const pending = Array.from({ length: 4 }, () => requestRefund(order.id));
      await waitForLockWaiters(pool(), 4);
      await side.query('COMMIT');
      responses = await Promise.all(pending);
    } finally {
      await side.end();
    }
    expect(responses.filter((r) => r.statusCode === 202)).toHaveLength(1);
    for (const r of responses.filter((x) => x.statusCode !== 202)) {
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: 'REFUND_ALREADY_REQUESTED' });
    }
    expect(await refundRows(order.id)).toHaveLength(1);
  });
});

describe('processing through the real worker', () => {
  it('completes the refund: order and payment refunded; stock, coupon and counters untouched', async () => {
    const order = await paidOrder({ email: ALICE, items: mug(2), couponCode: 'WELCOME10' });
    const before = {
      stock: await stockOf(pool(), 'prd_008'),
      coupon: await couponState(pool(), 'cus_001', 'WELCOME10'),
      counters: await counters(pool(), 'cus_001'),
    };
    expect(before.coupon.status).toBe('consumed');
    const refundId = await requested(order);

    const worker = createBoss({
      connectionString: t.databaseUrl,
      role: 'worker',
      onError: () => undefined,
    });
    await worker.start();
    await startWorker({
      db: t.database.db,
      boss: worker,
      log,
      mailer: new FakeMailer(),
      pollingIntervalSeconds: 0.5,
    });
    try {
      await vi.waitFor(
        async () => {
          expect((await refundRows(order.id))[0]?.status).toBe('succeeded');
        },
        { timeout: 15_000, interval: 100 },
      );
    } finally {
      await worker.stop({ graceful: false });
    }

    const after = await detail(order.id);
    expect(after).toMatchObject({
      orderStatus: 'refunded',
      paymentStatus: 'refunded',
      availableActions: [],
      refund: {
        id: refundId,
        status: 'succeeded',
        amountMinor: order.totals.totalMinor,
        failureReason: null,
      },
    });
    expect(after.refundedAt).not.toBeNull();
    expect(after.refund?.completedAt).not.toBeNull();
    expect(await providerRecords(refundId)).toEqual([{ outcome: 'succeeded' }]);
    expect({
      stock: await stockOf(pool(), 'prd_008'),
      coupon: await couponState(pool(), 'cus_001', 'WELCOME10'),
      counters: await counters(pool(), 'cus_001'),
    }).toEqual(before);

    // Refunded is final: no second refund, no payment.
    const again = await requestRefund(order.id);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'ORDER_REFUNDED' });
    expect((await payOrder(t.app, order.id)).json()).toMatchObject({ code: 'ORDER_REFUNDED' });
  });

  it('refunds a zero-total order (100% coupon) the same way', async () => {
    const order = await paidOrder({
      email: 'aoife@example.com',
      items: mug(1),
      couponCode: 'FREE100',
    });
    expect(order.totals.totalMinor).toBe(0);
    const refundId = await requested(order);
    expect(await processRefund(t.database.db, scriptedProvider().provider, refundId, log)).toBe(
      'succeeded',
    );
    expect(await detail(order.id)).toMatchObject({
      paymentStatus: 'refunded',
      refund: { status: 'succeeded', amountMinor: 0 },
    });
  });
});

describe('provider failures and recovery', () => {
  it('a declined refund fails, leaves the order paid, and a new request can then succeed', async () => {
    const order = await paidOrder();
    const first = await requested(order);
    const { provider } = scriptedProvider('decline', 'succeed');
    expect(await processRefund(t.database.db, provider, first, log)).toBe('declined');
    const declined = await detail(order.id);
    expect(declined).toMatchObject({
      orderStatus: 'confirmed',
      paymentStatus: 'paid',
      refundedAt: null,
      refund: { id: first, status: 'failed', failureReason: 'provider_declined' },
      availableActions: ['requestRefund'],
    });

    const second = await requested(order);
    expect(second).not.toBe(first);
    expect(await processRefund(t.database.db, provider, second, log)).toBe('succeeded');
    expect((await refundRows(order.id)).map((r) => r.status)).toEqual(['failed', 'succeeded']);
    expect((await detail(order.id)).paymentStatus).toBe('refunded');
  });

  it('a temporary provider outage is counted and retried; the retry succeeds', async () => {
    const order = await paidOrder();
    const refundId = await requested(order);
    const { provider, calls } = scriptedProvider('unavailable', 'succeed');
    await expect(processRefund(t.database.db, provider, refundId, log)).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
    expect(await refundRows(order.id)).toMatchObject([{ status: 'requested', attempts: 1 }]);
    expect((await orderRow(pool(), order.id)).payment_status).toBe('paid');
    expect(await providerRecords(refundId)).toEqual([]);

    expect(await processRefund(t.database.db, provider, refundId, log)).toBe('succeeded');
    expect(await refundRows(order.id)).toMatchObject([{ status: 'succeeded', attempts: 2 }]);
    expect(calls.decisions).toBe(2);
  });

  it('provider succeeded but the worker crashed before recording it: the retry records it without refunding twice', async () => {
    const order = await paidOrder();
    const refundId = await requested(order);
    const { provider, calls } = scriptedProvider('succeed');
    // The "crash": recording the result fails once, after the provider has refunded.
    await sql(`CREATE SEQUENCE record_fault`);
    await sql(`CREATE FUNCTION fail_record_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.payment_status = 'refunded' AND nextval('record_fault') = 1 THEN
        RAISE EXCEPTION 'crash before commit'; END IF; RETURN NEW; END $$`);
    await sql(
      `CREATE TRIGGER fail_record_once BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION fail_record_once()`,
    );
    try {
      await expect(processRefund(t.database.db, provider, refundId, log)).rejects.toMatchObject({
        cause: { message: 'crash before commit' },
      });
      // Money moved at the provider; locally nothing changed (refund and order roll back together).
      expect(await providerRecords(refundId)).toEqual([{ outcome: 'succeeded' }]);
      expect(await refundRows(order.id)).toMatchObject([{ status: 'requested' }]);
      expect((await orderRow(pool(), order.id)).payment_status).toBe('paid');

      expect(await processRefund(t.database.db, provider, refundId, log)).toBe('succeeded');
    } finally {
      await sql('DROP TRIGGER fail_record_once ON orders');
      await sql('DROP FUNCTION fail_record_once()');
      await sql('DROP SEQUENCE record_fault');
    }
    expect(calls.decisions).toBe(1); // the retry was answered from the provider's record
    expect(await providerRecords(refundId)).toHaveLength(1);
    expect((await detail(order.id)).paymentStatus).toBe('refunded');
  });

  it('duplicate concurrent jobs for one refund move the money once and record it once', async () => {
    const order = await paidOrder();
    const refundId = await requested(order);
    const { provider } = scriptedProvider('succeed');
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => processRefund(t.database.db, provider, refundId, log)),
    );
    expect(outcomes.filter((o) => o === 'succeeded')).toHaveLength(1);
    expect(outcomes.filter((o) => o !== 'succeeded').every((o) => o === 'not_requested')).toBe(
      true,
    );
    // Concurrent first calls may each reach the provider, but its idempotency record admits one
    // refund per key, and every caller gets that record's outcome.
    expect(await providerRecords(refundId)).toHaveLength(1);
    expect(await refundRows(order.id)).toMatchObject([{ status: 'succeeded', attempts: 1 }]);
  });

  describe('retries exhausted: unknown outcome (dead-letter handler)', () => {
    /** A provider call held "in flight": it has passed the replay check and waits to decide. */
    function inFlightProvider() {
      let decide: (decision: ProviderDecision) => void = () => undefined;
      let reachedProvider: () => void = () => undefined;
      const atProvider = new Promise<void>((resolve) => {
        reachedProvider = resolve;
      });
      const provider = createSimulatedRefundProvider(t.database.db, () => {
        reachedProvider();
        return new Promise<ProviderDecision>((resolve) => {
          decide = resolve;
        });
      });
      return {
        provider,
        atProvider,
        finish: (decision: ProviderDecision) => {
          decide(decision);
        },
      };
    }
    async function succeededAtProvider(orderId: string) {
      const r = await sql(
        `SELECT count(*)::int AS n FROM fake_provider_refunds p JOIN refunds r ON r.id = p.refund_id
         WHERE r.order_id = $1 AND p.outcome = 'succeeded'`,
        [orderId],
      );
      return (r.rows[0] as { n: number }).n;
    }

    it('a late provider success after the refund was given up on cannot refund: the key is voided first', async () => {
      const order = await paidOrder();
      const first = await requested(order);
      const { provider, atProvider, finish } = inFlightProvider();
      // The worker's call is in flight at the provider when the dead-letter handler runs.
      const inFlight = processRefund(t.database.db, provider, first, log);
      await atProvider;

      expect(await resolveExhaustedRefund(t.database.db, provider, first, log)).toBe('cancelled');
      expect(await providerRecords(first)).toEqual([{ outcome: 'cancelled' }]);
      expect(await detail(order.id)).toMatchObject({
        paymentStatus: 'paid',
        refund: { id: first, status: 'failed', failureReason: 'provider_unavailable' },
        availableActions: ['requestRefund'],
      });

      // The late success arrives: the voided key cannot refund, and nothing changes.
      finish('succeed');
      expect(await inFlight).toBe('not_requested');
      expect(await providerRecords(first)).toEqual([{ outcome: 'cancelled' }]);
      expect(await refundRows(order.id)).toMatchObject([{ id: first, status: 'failed' }]);

      // The customer's new request refunds once, and only once in total.
      const second = await requested(order);
      expect(await processRefund(t.database.db, scriptedProvider().provider, second, log)).toBe(
        'succeeded',
      );
      expect(await succeededAtProvider(order.id)).toBe(1);
      expect((await detail(order.id)).paymentStatus).toBe('refunded');
    });

    it('an in-flight call that succeeds first wins: the handler records the success, not a failure', async () => {
      const order = await paidOrder();
      const refundId = await requested(order);
      const { provider, atProvider, finish } = inFlightProvider();
      const inFlight = processRefund(t.database.db, provider, refundId, log);
      await atProvider;
      finish('succeed');
      // Provider has recorded the success; locally it may not be recorded yet. Either way:
      await vi.waitFor(async () => {
        expect(await providerRecords(refundId)).toEqual([{ outcome: 'succeeded' }]);
      });
      const [byHandler, byWorker] = await Promise.all([
        resolveExhaustedRefund(t.database.db, provider, refundId, log),
        inFlight,
      ]);
      expect([byHandler, byWorker].sort()).toEqual(['not_requested', 'succeeded']);
      expect(await detail(order.id)).toMatchObject({
        paymentStatus: 'refunded',
        refund: { status: 'succeeded' },
      });
      expect(await succeededAtProvider(order.id)).toBe(1);
    });

    it('provider unreachable: the outcome stays unknown, the refund stays in progress, and no new refund can be requested', async () => {
      const order = await paidOrder();
      const refundId = await requested(order);
      const unreachable: RefundProvider = {
        refund: () => Promise.reject(new ProviderUnavailableError()),
        cancel: () => Promise.reject(new ProviderUnavailableError()),
      };
      await expect(
        resolveExhaustedRefund(t.database.db, unreachable, refundId, log),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(await detail(order.id)).toMatchObject({
        paymentStatus: 'paid',
        refund: { status: 'requested' },
        availableActions: [],
      });
      const again = await requestRefund(order.id);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'REFUND_ALREADY_REQUESTED' });

      // Once the provider answers, reconciliation is safe to run any number of times.
      const { provider } = scriptedProvider();
      const results = await Promise.all([
        resolveExhaustedRefund(t.database.db, provider, refundId, log),
        resolveExhaustedRefund(t.database.db, provider, refundId, log),
      ]);
      expect(results.sort()).toEqual(['cancelled', 'not_requested']);
      expect(await resolveExhaustedRefund(t.database.db, provider, refundId, log)).toBe(
        'not_requested',
      );
      expect(await refundRows(order.id)).toMatchObject([
        { status: 'failed', failure_reason: 'provider_unavailable' },
      ]);
    });

    it('provider had already succeeded (crash, then outages): the success is recorded', async () => {
      const order = await paidOrder();
      const refundId = await requested(order);
      const { provider } = scriptedProvider('succeed');
      await provider.refund({
        idempotencyKey: refundId,
        amountMinor: order.totals.totalMinor,
        currency: 'GBP',
      });
      expect(await resolveExhaustedRefund(t.database.db, provider, refundId, log)).toBe(
        'succeeded',
      );
      expect(await detail(order.id)).toMatchObject({
        paymentStatus: 'refunded',
        refund: { status: 'succeeded' },
      });
    });
  });
});
