import { randomUUID } from 'node:crypto';

import type { OrderDetail, OrderSearchResponse, QuoteResponse } from '@fena/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestApp, type TestApp } from '../helpers/app.js';
import { ALICE, couponState, mug, persistedState, placeOrder, stockOf } from '../helpers/orders.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

const sql = (text: string, values: unknown[] = []) => t.database.pool.query(text, values);
const order = (body: Record<string, unknown>, key?: string) => placeOrder(t.app, body, key);
const detail = async (id: string) =>
  (await t.app.inject({ method: 'GET', url: `/api/orders/${id}` })).json<OrderDetail>();

describe('POST /api/orders — creation', () => {
  it('creates the order, reserves stock and coupon, and schedules expiry, all in one step', async () => {
    const before = await stockOf(t.database.pool, 'prd_008');
    const countersBefore = await sql(
      `SELECT completed_orders_count, abandoned_orders_count FROM customers WHERE id = 'cus_001'`,
    );
    const response = await order({
      email: ' Alice@Example.com ',
      items: mug(),
      couponCode: 'welcome10',
    });

    expect(response.statusCode).toBe(201);
    const body = response.json<OrderDetail>();
    expect(body).toMatchObject({
      orderStatus: 'awaiting_payment',
      paymentStatus: 'pending',
      customer: { name: 'Alice Taylor', maskedEmail: 'a***@example.com' },
      deliveryCountry: 'GB',
      currency: 'GBP',
      vatRateBps: 2000,
      coupon: { code: 'WELCOME10', discountBps: 1000 },
      lines: [
        {
          productId: 'prd_008',
          productName: 'Ceramic Mug',
          unitPriceMinor: 333,
          quantity: 3,
          backorderedQuantity: 0,
          amounts: { subtotalMinor: 999, discountMinor: 100, vatMinor: 180, totalMinor: 1079 },
        },
      ],
      totals: { subtotalMinor: 999, discountMinor: 100, vatMinor: 180, totalMinor: 1079 },
      paidAt: null,
      paymentAttempts: [],
      refund: null,
      confirmationEmail: null,
      availableActions: ['pay'],
    });
    // Exactly 10 minutes, measured on the database clock.
    expect(Date.parse(body.expiresAt) - Date.parse(body.createdAt)).toBe(10 * 60 * 1000);

    expect(await stockOf(t.database.pool, 'prd_008')).toBe(before - 3);
    expect(await couponState(t.database.pool, 'cus_001', 'WELCOME10')).toEqual({
      status: 'reserved',
      order_id: body.id,
    });
    const jobs = await sql(
      `SELECT data, start_after > o.expires_at AS after_deadline,
              start_after - o.expires_at <= interval '1 second' AS promptly
       FROM pgboss.job j JOIN orders o ON o.id = (j.data->>'orderId')::uuid
       WHERE j.name = 'order.expire' AND o.id = $1`,
      [body.id],
    );
    expect(jobs.rows).toEqual([
      { data: { orderId: body.id }, after_deadline: true, promptly: true },
    ]);
    // Counters change on payment/expiry only.
    const counters = await sql(
      `SELECT completed_orders_count, abandoned_orders_count FROM customers WHERE id = 'cus_001'`,
    );
    expect(counters.rows).toEqual(countersBefore.rows);
  });

  it.each([
    ['IE/EUR, 12.5 %', { email: 'siobhan@example.com', items: mug(), couponCode: 'HALF12' }],
    [
      'category coupon on a mixed cart',
      {
        email: 'dana.smith@example.com',
        items: [{ productId: 'prd_005', quantity: 1 }, ...mug(2)],
        couponCode: 'ELEC5',
      },
    ],
    [
      'zero total (100 % coupon)',
      { email: 'aoife@example.com', items: mug(1), couponCode: 'FREE100' },
    ],
    ['GB VAT on EUR prices', { email: 'ben@example.com', items: mug(2), couponCode: 'WELCOME10' }],
  ])('charges exactly what the quote showed: %s', async (_, body) => {
    const quote = (
      await t.app.inject({ method: 'POST', url: '/api/quotes', payload: body })
    ).json<QuoteResponse>();
    expect(quote.canPlaceOrder).toBe(true);

    const response = await order(body);
    expect(response.statusCode).toBe(201);
    const created = response.json<OrderDetail>();
    expect(created.totals).toEqual(quote.totals);
    expect(created.currency).toBe(quote.currency);
    expect(created.vatRateBps).toBe(quote.vatRateBps);
    const byProduct = (a: { productId: string }, b: { productId: string }) =>
      a.productId.localeCompare(b.productId);
    expect(created.lines.map(({ productId, amounts }) => ({ productId, amounts }))).toEqual(
      [...quote.lines].sort(byProduct).map(({ productId, amounts }) => ({ productId, amounts })),
    );
  });

  it('a zero-total order is still created unpaid and payable', async () => {
    const found = await t.app.inject({
      method: 'POST',
      url: '/api/orders/search',
      payload: { email: 'aoife@example.com' },
    });
    const [zero] = found.json<OrderSearchResponse>().orders;
    expect(zero).toMatchObject({ totalMinor: 0, paymentStatus: 'pending' });
    expect((await detail(zero?.id ?? '')).availableActions).toEqual(['pay']);
  });

  it('records backorders and lets backorderable stock go negative', async () => {
    const desk = await stockOf(t.database.pool, 'prd_003'); // 0, backorderable
    const sleeve = await stockOf(t.database.pool, 'prd_011'); // 3, backorderable
    const response = await order({
      email: 'charlie@example.com',
      items: [
        { productId: 'prd_011', quantity: 5 },
        { productId: 'prd_003', quantity: 2 },
      ],
    });
    expect(response.statusCode).toBe(201);
    expect(
      response.json<OrderDetail>().lines.map((l) => [l.productId, l.backorderedQuantity]),
    ).toEqual([
      ['prd_003', 2],
      ['prd_011', 2],
    ]);
    expect(await stockOf(t.database.pool, 'prd_003')).toBe(desk - 2);
    expect(await stockOf(t.database.pool, 'prd_011')).toBe(sleeve - 5);

    // Stock now owed (negative): the whole next line is backordered.
    const next = await order({
      email: 'charlie@example.com',
      items: [{ productId: 'prd_011', quantity: 1 }],
    });
    expect(next.json<OrderDetail>().lines[0]?.backorderedQuantity).toBe(1);
    expect(await stockOf(t.database.pool, 'prd_011')).toBe(sleeve - 6);
  });
});

describe('POST /api/orders — rejections write nothing', () => {
  it.each([
    [
      'insufficient stock',
      { email: ALICE, items: [{ productId: 'prd_002', quantity: 2 }] },
      409,
      { code: 'INSUFFICIENT_STOCK', details: { items: [{ productId: 'prd_002', available: 1 }] } },
    ],
    [
      'out-of-stock line among available ones',
      {
        email: ALICE,
        items: [
          ...mug(1),
          { productId: 'prd_004', quantity: 1 },
          { productId: 'prd_009', quantity: 1 },
        ],
      },
      409,
      { code: 'INSUFFICIENT_STOCK', details: { items: [{ productId: 'prd_009', available: 0 }] } },
    ],
    [
      'product not sold in the customer currency',
      { email: 'siobhan@example.com', items: [...mug(1), { productId: 'prd_006', quantity: 1 }] },
      422,
      { code: 'PRODUCT_NOT_AVAILABLE_IN_CURRENCY', details: { productIds: ['prd_006'] } },
    ],
    [
      'unknown customer',
      { email: 'nobody@example.com', items: mug() },
      422,
      { code: 'CUSTOMER_NOT_FOUND' },
    ],
    [
      'unknown product',
      { email: ALICE, items: [{ productId: 'prd_404', quantity: 1 }] },
      422,
      { code: 'PRODUCT_NOT_FOUND' },
    ],
    [
      'expired coupon',
      { email: ALICE, items: mug(), couponCode: 'SPRING15' },
      422,
      { code: 'COUPON_EXPIRED' },
    ],
    [
      'coupon with no eligible line',
      { email: ALICE, items: mug(), couponCode: 'FURN20' },
      422,
      { code: 'COUPON_NOT_APPLICABLE' },
    ],
    [
      'duplicate product',
      { email: ALICE, items: [...mug(1), ...mug(1)] },
      400,
      { code: 'DUPLICATE_PRODUCT' },
    ],
    [
      'client-supplied price',
      { email: ALICE, items: [{ productId: 'prd_008', quantity: 1, unitPriceMinor: 1 }] },
      400,
      { code: 'VALIDATION_ERROR' },
    ],
  ])('%s', async (_, body, status, problem) => {
    const before = await persistedState(t.database.pool);
    const response = await order(body);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject(problem);
    expect(await persistedState(t.database.pool)).toEqual(before);
  });

  it.each([
    ['missing', {}],
    ['not a UUID', { 'idempotency-key': 'abc' }],
  ])('requires an Idempotency-Key header (%s)', async (_, headers) => {
    const before = await persistedState(t.database.pool);
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers,
      payload: { email: ALICE, items: mug() },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await persistedState(t.database.pool)).toEqual(before);
  });
});

describe('POST /api/orders — rollback on failure mid-transaction', () => {
  // Faults are injected with temporary triggers, so the production code runs unmodified.
  // 1) after stock, order and lines are written, while reserving the coupon;
  // 2) at the very last step, after the expiry job was enqueued.
  it.each([
    ['coupon reservation', 'customer_coupons', 'UPDATE'],
    ['storing the idempotent response (after enqueue)', 'idempotency_keys', 'UPDATE'],
  ])(
    'a failure during %s leaves no trace, and a retry with the same key succeeds',
    async (_, table, event) => {
      await sql(`CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected fault'; END $$`);
      await sql(
        `CREATE TRIGGER injected_fault BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_once()`,
      );
      const before = await persistedState(t.database.pool);
      const key = randomUUID();
      const body = {
        email: ALICE,
        items: [{ productId: 'prd_004', quantity: 2 }],
        couponCode: 'FURN20',
      };
      try {
        const failed = await order(body, key);
        expect(failed.statusCode).toBe(500);
        expect(failed.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(JSON.stringify(failed.json())).not.toContain('injected fault'); // no internals leak
        expect(await persistedState(t.database.pool)).toEqual(before);
      } finally {
        await sql(`DROP TRIGGER injected_fault ON ${table}`);
        await sql(`DROP FUNCTION fail_once()`);
      }

      const retried = await order(body, key);
      expect(retried.statusCode).toBe(201);
      expect(retried.headers['idempotent-replayed']).toBeUndefined();
      // Release what the successful retry reserved so the next case starts from the same state.
      const id = retried.json<OrderDetail>().id;
      await sql(
        `UPDATE customer_coupons SET status = 'available', order_id = NULL WHERE order_id = $1`,
        [id],
      );
    },
  );
});

describe('revalidation inside the order transaction', () => {
  it('uses current price, stock, coupon and customer data, not what an earlier quote showed', async () => {
    const body = { email: 'charlie@example.com', items: [{ productId: 'prd_010', quantity: 2 }] };
    const quote = (
      await t.app.inject({ method: 'POST', url: '/api/quotes', payload: body })
    ).json<QuoteResponse>();
    const quotedPrice = quote.lines[0]?.unitPriceMinor ?? 0;

    await sql(`UPDATE products SET price_gbp_minor = price_gbp_minor + 100 WHERE id = 'prd_010'`);
    await sql(`UPDATE customers SET name = 'Charlie Renamed' WHERE id = 'cus_005'`);
    const created = (await order(body)).json<OrderDetail>();
    expect(created.lines[0]?.unitPriceMinor).toBe(quotedPrice + 100);
    expect(created.customer.name).toBe('Charlie Renamed');

    // Stock sold out after the quote.
    await sql(`UPDATE products SET in_stock = 1 WHERE id = 'prd_010'`);
    expect((await order(body)).json()).toMatchObject({ code: 'INSUFFICIENT_STOCK' });

    // Coupon expired after the quote.
    const withCoupon = { email: 'siobhan@example.com', items: mug(1), couponCode: 'HALF12' };
    await sql(
      `UPDATE customer_coupons SET status = 'available', order_id = NULL WHERE customer_id = 'cus_002' AND code = 'HALF12'`,
    );
    expect(
      (await t.app.inject({ method: 'POST', url: '/api/quotes', payload: withCoupon })).statusCode,
    ).toBe(200);
    await sql(
      `UPDATE customer_coupons SET expired = true WHERE customer_id = 'cus_002' AND code = 'HALF12'`,
    );
    expect((await order(withCoupon)).json()).toMatchObject({ code: 'COUPON_EXPIRED' });
  });
});

describe('snapshots', () => {
  it('later changes to catalogue, VAT, coupon and customer do not alter an existing order', async () => {
    const response = await order({
      email: 'dana.smith@example.com',
      items: [{ productId: 'prd_004', quantity: 1 }],
    });
    expect(response.statusCode).toBe(201);
    const created = response.json<OrderDetail>();

    await sql(
      `UPDATE products SET price_gbp_minor = 1, name = 'Renamed', category = NULL WHERE id = 'prd_004'`,
    );
    await sql(`UPDATE vat_rates SET rate_bps = 500 WHERE country = 'GB'`);
    await sql(
      `UPDATE customers SET name = 'Someone Else', email = 'other@example.com', delivery_country = 'IE' WHERE id = 'cus_006'`,
    );
    try {
      expect(await detail(created.id)).toEqual(created);
    } finally {
      await sql(`UPDATE vat_rates SET rate_bps = 2000 WHERE country = 'GB'`);
      await sql(
        `UPDATE customers SET email = 'Dana.Smith@Example.com', name = 'Dana Smith', delivery_country = 'GB' WHERE id = 'cus_006'`,
      );
    }
  });
});

describe('GET /api/orders/:orderId', () => {
  it('returns 404 for an unknown id and 400 for a malformed one', async () => {
    const unknown = await t.app.inject({ method: 'GET', url: `/api/orders/${randomUUID()}` });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: 'ORDER_NOT_FOUND' });
    expect((await t.app.inject({ method: 'GET', url: '/api/orders/42' })).statusCode).toBe(400);
  });

  it('derives availableActions from the persisted state and the DB clock', async () => {
    const { id } = (await order({ email: ALICE, items: mug(1) })).json<OrderDetail>();
    expect((await detail(id)).availableActions).toEqual(['pay']);

    // Past the deadline but not yet expired by the worker: no longer payable.
    await sql(
      `UPDATE orders SET created_at = now() - interval '20 minutes', expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    expect((await detail(id)).availableActions).toEqual([]);

    await sql(
      `UPDATE orders SET order_status = 'confirmed', payment_status = 'paid', paid_at = now() WHERE id = $1`,
      [id],
    );
    expect((await detail(id)).availableActions).toEqual(['requestRefund']);

    await sql(
      `INSERT INTO refunds (order_id, amount_minor) SELECT id, total_minor FROM orders WHERE id = $1`,
      [id],
    );
    expect((await detail(id)).availableActions).toEqual([]);
  });
});

describe('POST /api/orders/search', () => {
  it('lists only that customer, newest first, with keyset pagination and no personal data', async () => {
    const email = 'charlie@example.com';
    const own = await sql(`SELECT count(*)::int AS n FROM orders WHERE customer_id = 'cus_005'`);
    const ids: string[] = [];
    for (const quantity of [1, 2, 3]) {
      ids.push((await order({ email, items: mug(quantity) })).json<OrderDetail>().id);
    }
    const total = (own.rows[0] as { n: number }).n + 3;

    const search = (payload: Record<string, unknown>) =>
      t.app.inject({ method: 'POST', url: '/api/orders/search', payload });
    const first = (
      await search({ email: ' CHARLIE@example.com', limit: 2 })
    ).json<OrderSearchResponse>();
    expect(first.orders.map((o) => o.id)).toEqual([ids[2], ids[1]]);
    expect(first.orders[0]).toEqual({
      id: ids[2],
      createdAt: expect.any(String) as string,
      expiresAt: expect.any(String) as string,
      orderStatus: 'awaiting_payment',
      paymentStatus: 'pending',
      currency: 'GBP',
      totalMinor: 1199,
      itemCount: 3,
    });

    const seen = [...first.orders];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = (await search({ email, limit: 2, cursor })).json<OrderSearchResponse>();
      seen.push(...page.orders);
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen.map((o) => o.id)).size).toBe(total);
    const times = seen.map((o) => Date.parse(o.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    // Another customer's cursor or orders never appear.
    const alices = (await search({ email: ALICE })).json<OrderSearchResponse>();
    expect(alices.orders.some((o) => ids.includes(o.id))).toBe(false);
    const foreignCursor = (
      await search({ email: ALICE, cursor: ids[0] })
    ).json<OrderSearchResponse>();
    expect(foreignCursor).toEqual({ orders: [], nextCursor: null });

    const unknown = await search({ email: 'nobody@example.com' });
    expect(unknown.statusCode).toBe(422);
  });
});
