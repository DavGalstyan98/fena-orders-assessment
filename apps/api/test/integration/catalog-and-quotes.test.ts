import type { ProductList, QuoteRequest } from '@fena/contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DatabaseHandle } from '../../src/db/client.js';
import { customerCoupons, products } from '../../src/db/schema.js';
import { createOrder } from '../helpers/fixtures.js';
import { startTestApp, type TestApp } from '../helpers/app.js';

let testApp: TestApp;
let database: DatabaseHandle;
let app: FastifyInstance;

beforeAll(async () => {
  testApp = await startTestApp();
  ({ database, app } = testApp);
});

afterAll(() => testApp.close());

const quote = (payload: QuoteRequest | Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/quotes', payload });

const alice = 'alice@example.com';
const mug = (quantity = 3) => [{ productId: 'prd_008', quantity }];

/** Everything a quote must never change. */
async function mutableState(): Promise<unknown> {
  const result = await database.pool.query(`
    SELECT
      (SELECT json_agg(p ORDER BY id) FROM (SELECT id, in_stock, updated_at FROM products) p) AS products,
      (SELECT json_agg(c ORDER BY id) FROM (SELECT id, status, order_id, consumed_at, updated_at FROM customer_coupons) c) AS coupons,
      (SELECT json_agg(u ORDER BY id) FROM (SELECT id, completed_orders_count, abandoned_orders_count, updated_at FROM customers) u) AS customers,
      (SELECT count(*) FROM orders) AS orders,
      (SELECT count(*) FROM pgboss.job) AS jobs`);
  return result.rows;
}

describe('GET /api/products', () => {
  it('lists the catalogue with per-currency prices and availability', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/products' });
    expect(response.statusCode).toBe(200);
    const { products: list } = response.json<ProductList>();
    expect(list).toHaveLength(12);
    const byId = new Map(list.map((p) => [p.id, p]));
    expect(byId.get('prd_002')).toEqual({
      id: 'prd_002',
      name: 'Ergonomic Office Chair',
      shortDescription: 'Adjustable lumbar support. Last unit.',
      category: 'furniture',
      prices: { GBP: 18999, EUR: 21999 },
      availability: 'in_stock',
      maxOrderQuantity: 1,
    });
    expect(byId.get('prd_003')).toMatchObject({ availability: 'backorder', maxOrderQuantity: 99 });
    expect(byId.get('prd_009')).toMatchObject({
      availability: 'out_of_stock',
      maxOrderQuantity: 0,
    });
    expect(byId.get('prd_006')).toMatchObject({ prices: { GBP: 32999, EUR: null } });
    expect(byId.get('prd_012')).toMatchObject({ prices: { GBP: null, EUR: null } });
  });
});

describe('POST /api/quotes — pricing (server-side, per approved rules)', () => {
  it('returns the full priced quote and nothing else (no customer data leaks)', async () => {
    const response = await quote({ email: alice, items: mug(), couponCode: 'welcome10' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      currency: 'GBP',
      deliveryCountry: 'GB',
      vatRateBps: 2000,
      coupon: { code: 'WELCOME10', discountBps: 1000, category: null },
      lines: [
        {
          productId: 'prd_008',
          name: 'Ceramic Mug',
          category: null,
          quantity: 3,
          unitPriceMinor: 333,
          backorderedQuantity: 0,
          discountEligible: true,
          amounts: { subtotalMinor: 999, discountMinor: 100, vatMinor: 180, totalMinor: 1079 },
          unavailableReason: null,
        },
      ],
      totals: { subtotalMinor: 999, discountMinor: 100, vatMinor: 180, totalMinor: 1079 },
      canPlaceOrder: true,
    });
  });

  it.each([
    [
      'IE/EUR, 12.5 %',
      { email: 'siobhan@example.com', items: mug(), couponCode: 'HALF12' },
      'EUR',
      'IE',
      2300,
      1288,
    ],
    [
      'GB/GBP, furniture-only coupon',
      {
        email: alice,
        items: [
          { productId: 'prd_001', quantity: 1 },
          { productId: 'prd_005', quantity: 1 },
        ],
        couponCode: 'FURN20',
      },
      'GBP',
      'GB',
      2000,
      63_598,
    ],
    [
      'IE/GBP, 100 % coupon → zero total',
      {
        email: 'aoife@example.com',
        items: [{ productId: 'prd_002', quantity: 1 }],
        couponCode: 'FREE100',
      },
      'GBP',
      'IE',
      2300,
      0,
    ],
    [
      'GB/EUR, GB VAT on EUR prices',
      {
        email: 'ben@example.com',
        items: [{ productId: 'prd_005', quantity: 1 }],
        couponCode: 'WELCOME10',
      },
      'EUR',
      'GB',
      2000,
      16_199,
    ],
    [
      'IE/GBP without coupon uses IE VAT',
      { email: 'aoife@example.com', items: mug(), couponCode: undefined },
      'GBP',
      'IE',
      2300,
      1229,
    ],
  ] as const)('%s', async (_, body, currency, country, vat, total) => {
    const response = await quote(body);
    expect(response.statusCode).toBe(200);
    const json = response.json<{
      currency: string;
      deliveryCountry: string;
      vatRateBps: number;
      totals: { totalMinor: number };
      canPlaceOrder: boolean;
    }>();
    expect([
      json.currency,
      json.deliveryCountry,
      json.vatRateBps,
      json.totals.totalMinor,
      json.canPlaceOrder,
    ]).toEqual([currency, country, vat, total, true]);
  });

  it('matches the customer by email case-insensitively', async () => {
    const response = await quote({ email: '  DANA.smith@example.com ', items: mug(1) });
    expect(response.statusCode).toBe(200);
  });
});

describe('POST /api/quotes — availability', () => {
  it('flags a product not priced in the customer currency and blocks ordering', async () => {
    const response = await quote({
      email: 'siobhan@example.com',
      items: [{ productId: 'prd_006', quantity: 1 }, ...mug(1)],
    });
    expect(response.statusCode).toBe(200);
    const json = response.json<{
      lines: { unitPriceMinor: number | null; amounts: unknown; unavailableReason: unknown }[];
      totals: unknown;
      canPlaceOrder: boolean;
    }>();
    expect(json.lines[0]).toMatchObject({
      unitPriceMinor: null,
      amounts: null,
      unavailableReason: { code: 'NOT_PRICED_IN_CURRENCY' },
    });
    expect(json.totals).toBeNull(); // no partial sum is offered as payable
    expect(json.lines[1]).toMatchObject({ amounts: { totalMinor: 491 } }); // the mug line itself is priced
    expect(json.canPlaceOrder).toBe(false);
  });

  it('flags insufficient stock for non-backorder products with the available quantity', async () => {
    const response = await quote({
      email: alice,
      items: [
        { productId: 'prd_002', quantity: 2 },
        { productId: 'prd_009', quantity: 1 },
      ],
    });
    const json = response.json<{
      lines: { unavailableReason: unknown }[];
      canPlaceOrder: boolean;
    }>();
    expect(json.lines.map((l) => l.unavailableReason)).toEqual([
      { code: 'INSUFFICIENT_STOCK', available: 1 },
      { code: 'INSUFFICIENT_STOCK', available: 0 },
    ]);
    expect(json.canPlaceOrder).toBe(false);
  });

  it('allows backorders and reports the backordered quantity', async () => {
    const response = await quote({
      email: alice,
      items: [
        { productId: 'prd_011', quantity: 5 },
        { productId: 'prd_003', quantity: 2 },
      ],
    });
    const json = response.json<{
      lines: { backorderedQuantity: number; unavailableReason: unknown }[];
      canPlaceOrder: boolean;
    }>();
    expect(json.lines.map((l) => [l.backorderedQuantity, l.unavailableReason])).toEqual([
      [2, null],
      [2, null],
    ]);
    expect(json.canPlaceOrder).toBe(true);
  });
});

describe('POST /api/quotes — coupons', () => {
  it.each([
    ['expired', alice, 'SPRING15', 422, 'COUPON_EXPIRED'],
    ["another customer's code", 'charlie@example.com', 'WELCOME10', 422, 'COUPON_NOT_FOUND'],
    ['unknown code', alice, 'NOPE', 422, 'COUPON_NOT_FOUND'],
    ['category with no matching item', alice, 'FURN20', 422, 'COUPON_NOT_APPLICABLE'],
  ])('rejects an %s coupon', async (_, email, couponCode, status, code) => {
    const response = await quote({ email, items: mug(), couponCode });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ status, code });
  });

  it('judges category eligibility on requested items, even if that item is unavailable', async () => {
    // Monitor (electronics) is not sold in EUR; the coupon still "applies", the line is flagged instead.
    const response = await quote({
      email: 'siobhan@example.com',
      items: [{ productId: 'prd_006', quantity: 1 }, ...mug(1)],
      couponCode: 'ELEC15',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      canPlaceOrder: false,
      totals: null,
      lines: [
        { unavailableReason: { code: 'NOT_PRICED_IN_CURRENCY' } },
        { amounts: { discountMinor: 0 } },
      ],
    });
  });

  it('reports a coupon held by an unpaid order (409) and a consumed coupon (422)', async () => {
    const orderId = await createOrder(database.db);
    const where = and(eq(customerCoupons.customerId, 'cus_006'), eq(customerCoupons.code, 'ELEC5'));
    const dana = 'dana.smith@example.com';
    const items = [{ productId: 'prd_005', quantity: 1 }];

    // Reserve Dana's coupon with an order of hers.
    const danaOrder = await createOrder(database.db, {
      customerId: 'cus_006',
      customerEmail: 'Dana.Smith@Example.com',
      customerName: 'Dana Smith',
    });
    await database.db
      .update(customerCoupons)
      .set({ status: 'reserved', orderId: danaOrder })
      .where(where);
    const held = await quote({ email: dana, items, couponCode: 'ELEC5' });
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({ code: 'COUPON_IN_USE', details: { orderId: danaOrder } });

    await database.db
      .update(customerCoupons)
      .set({ status: 'consumed', consumedAt: sql`now()` })
      .where(where);
    const used = await quote({ email: dana, items, couponCode: 'ELEC5' });
    expect(used.statusCode).toBe(422);
    expect(used.json()).toMatchObject({ code: 'COUPON_ALREADY_USED' });
    expect(orderId).not.toBe(danaOrder);
  });
});

describe('POST /api/quotes — validation and errors (problem+json)', () => {
  it('unknown email → 422 CUSTOMER_NOT_FOUND', async () => {
    const response = await quote({ email: 'nobody@example.com', items: mug() });
    expect(response.statusCode).toBe(422);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toEqual({
      type: 'about:blank',
      title: 'Unprocessable Content',
      status: 422,
      code: 'CUSTOMER_NOT_FOUND',
      detail: 'No customer account exists for this email',
    });
  });

  it('unknown product → 422 PRODUCT_NOT_FOUND with the ids', async () => {
    const response = await quote({
      email: alice,
      items: [{ productId: 'prd_404', quantity: 1 }, ...mug()],
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: 'PRODUCT_NOT_FOUND',
      details: { productIds: ['prd_404'] },
    });
  });

  it('duplicate product → 400 DUPLICATE_PRODUCT', async () => {
    const response = await quote({ email: alice, items: [...mug(1), ...mug(2)] });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'DUPLICATE_PRODUCT' });
  });

  it.each([
    ['quantity 0', { email: alice, items: mug(0) }],
    ['quantity 100', { email: alice, items: mug(100) }],
    ['no items', { email: alice, items: [] }],
    [
      'client-supplied price',
      { email: alice, items: [{ productId: 'prd_008', quantity: 1, unitPriceMinor: 1 }] },
    ],
  ])('%s → 400 VALIDATION_ERROR', async (_, body) => {
    const response = await quote(body);
    expect(response.statusCode).toBe(400);
    const problem = response.json<{
      code: string;
      details: { issues: { path: string; message: string }[] };
    }>();
    expect(problem.code).toBe('VALIDATION_ERROR');
    expect(problem.details.issues.length).toBeGreaterThan(0);
    for (const issue of problem.details.issues) {
      expect(issue.path).toMatch(/^\//);
      expect(issue.message).not.toBe('');
    }
  });

  it('malformed JSON → 400 problem; unknown route → 404 problem', async () => {
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/quotes',
      headers: { 'content-type': 'application/json' },
      payload: '{"email":',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    const missing = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('quotes are read-only', () => {
  it('never change stock, coupons, customers, orders or jobs', async () => {
    const before = await mutableState();
    const responses = await Promise.all([
      quote({ email: alice, items: [{ productId: 'prd_002', quantity: 1 }], couponCode: 'FURN20' }),
      quote({
        email: 'aoife@example.com',
        items: [{ productId: 'prd_003', quantity: 5 }],
        couponCode: 'FREE100',
      }),
      quote({
        email: 'siobhan@example.com',
        items: [{ productId: 'prd_011', quantity: 9 }],
        couponCode: 'ELEC15',
      }),
      quote({ email: alice, items: mug(), couponCode: 'SPRING15' }),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 422]);
    expect(await mutableState()).toEqual(before);
  });

  it('reflects the current catalogue on every call (no stale prices)', async () => {
    await database.db
      .update(products)
      .set({ priceGbpMinor: 400 })
      .where(eq(products.id, 'prd_008'));
    const response = await quote({ email: 'charlie@example.com', items: mug(1) });
    expect(response.json()).toMatchObject({
      lines: [{ unitPriceMinor: 400 }],
      totals: { totalMinor: 480 },
    });
    await database.db
      .update(products)
      .set({ priceGbpMinor: 333 })
      .where(eq(products.id, 'prd_008'));
  });
});
