/**
 * The database is the last line of defence for business invariants. Each test
 * attempts a write that application code must never produce and asserts the *specific*
 * constraint that rejects it, so a dropped or weakened constraint fails a test.
 */
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import {
  customerCoupons,
  customers,
  notifications,
  orderLines,
  orders,
  paymentAttempts,
  products,
  refunds,
} from '../../src/db/schema.js';
import { seedDatabase } from '../../src/seed/seed.js';
import { loadSeedData } from '../../src/seed/seed-data.js';
import { violatedConstraint } from '../helpers/constraint-error.js';
import { createOrder, insertOrder, lineValues } from '../helpers/fixtures.js';
import { createMigratedDatabase } from '../helpers/test-database.js';

let database: DatabaseHandle;

beforeAll(async () => {
  database = createDatabase(await createMigratedDatabase());
  await seedDatabase(database.db, await loadSeedData());
});

afterAll(async () => {
  await database.close();
});

const db = () => database.db;

async function couponId(customerId: string, code: string): Promise<string> {
  const [row] = await db()
    .select({ id: customerCoupons.id })
    .from(customerCoupons)
    .where(and(eq(customerCoupons.customerId, customerId), eq(customerCoupons.code, code)));
  if (!row) throw new Error(`coupon ${code} not seeded for ${customerId}`);
  return row.id;
}

/** An order with two identical-priced lines (mug + notebook fixture values), totals 1998/400/2398. */
function twoLineOrder(): Promise<string> {
  return db().transaction((tx) =>
    insertOrder(tx, { subtotalMinor: 1998, vatMinor: 400, totalMinor: 2398 }, (id) => [
      lineValues(id),
      lineValues(id, { productId: 'prd_007', productName: 'Notebook' }),
    ]),
  );
}

describe('products: inventory', () => {
  it('rejects negative stock for a product that cannot be backordered', async () => {
    const update = db().update(products).set({ inStock: -1 }).where(eq(products.id, 'prd_002'));
    expect(await violatedConstraint(update)).toBe('products_stock_non_negative_unless_backorder');
  });

  it('allows negative stock (units owed) for a backorderable product', async () => {
    await db().update(products).set({ inStock: -3 }).where(eq(products.id, 'prd_003'));
    const [row] = await db()
      .select({ inStock: products.inStock })
      .from(products)
      .where(eq(products.id, 'prd_003'));
    expect(row?.inStock).toBe(-3);
  });

  it('rejects prices outside 0..MAX_UNIT_PRICE_MINOR', async () => {
    const negative = db()
      .update(products)
      .set({ priceGbpMinor: -1 })
      .where(eq(products.id, 'prd_001'));
    expect(await violatedConstraint(negative)).toBe('products_price_gbp_range');
    const tooLarge = db()
      .update(products)
      .set({ priceEurMinor: 10_000_001 })
      .where(eq(products.id, 'prd_001'));
    expect(await violatedConstraint(tooLarge)).toBe('products_price_eur_range');
  });
});

describe('customers', () => {
  it('treats emails as unique case-insensitively', async () => {
    const duplicate = db().insert(customers).values({
      id: 'cus_dup',
      name: 'Alice Again',
      email: 'ALICE@example.com',
      deliveryCountry: 'GB',
      orderCurrency: 'GBP',
    });
    expect(await violatedConstraint(duplicate)).toBe('customers_email_lower_key');
  });

  it('rejects negative order counters', async () => {
    const update = db()
      .update(customers)
      .set({ abandonedOrdersCount: -1 })
      .where(eq(customers.id, 'cus_005'));
    expect(await violatedConstraint(update)).toBe('customers_abandoned_orders_count_non_negative');
  });
});

describe('coupons: reservation lifecycle and ownership', () => {
  it('rejects a coupon marked reserved without an order', async () => {
    const id = await couponId('cus_001', 'WELCOME10');
    const update = db()
      .update(customerCoupons)
      .set({ status: 'reserved' })
      .where(eq(customerCoupons.id, id));
    expect(await violatedConstraint(update)).toBe('customer_coupons_status_fields_consistent');
  });

  it('rejects a consumed coupon without consumed_at', async () => {
    const orderId = await createOrder(db());
    const id = await couponId('cus_001', 'WELCOME10');
    const update = db()
      .update(customerCoupons)
      .set({ status: 'consumed', orderId })
      .where(eq(customerCoupons.id, id));
    expect(await violatedConstraint(update)).toBe('customer_coupons_status_fields_consistent');
  });

  it("rejects reserving a coupon for another customer's order", async () => {
    const aliceOrder = await createOrder(db());
    const bensCoupon = await couponId('cus_003', 'WELCOME10');
    const update = db()
      .update(customerCoupons)
      .set({ status: 'reserved', orderId: aliceOrder })
      .where(eq(customerCoupons.id, bensCoupon));
    expect(await violatedConstraint(update)).toBe('customer_coupons_order_belongs_to_customer_fk');
  });

  it("rejects an order that references another customer's coupon", async () => {
    const bensCoupon = await couponId('cus_003', 'WELCOME10');
    const insert = createOrder(db(), {
      couponId: bensCoupon,
      couponCode: 'WELCOME10',
      couponDiscountBps: 1000,
    });
    expect(await violatedConstraint(insert)).toBe('orders_coupon_belongs_to_customer_fk');
  });

  it('accepts a reservation by the owner order and stores codes normalised', async () => {
    const orderId = await createOrder(db());
    const id = await couponId('cus_001', 'FURN20');
    await db()
      .update(customerCoupons)
      .set({ status: 'reserved', orderId })
      .where(eq(customerCoupons.id, id));
    const lowercase = db()
      .update(customerCoupons)
      .set({ code: 'furn20' })
      .where(eq(customerCoupons.id, id));
    expect(await violatedConstraint(lowercase)).toBe('customer_coupons_code_format');
  });

  it('allows one code per customer', async () => {
    const duplicate = db()
      .insert(customerCoupons)
      .values({ customerId: 'cus_001', code: 'WELCOME10', discountBps: 500, expired: false });
    expect(await violatedConstraint(duplicate)).toBe('customer_coupons_customer_code_key');
  });
});

describe('orders: money', () => {
  it('rejects a total that is not subtotal - discount + VAT', async () => {
    expect(await violatedConstraint(createOrder(db(), { totalMinor: 1198 }))).toBe(
      'orders_amounts_valid',
    );
  });

  it('rejects negative amounts', async () => {
    expect(await violatedConstraint(createOrder(db(), { vatMinor: -1, totalMinor: 998 }))).toBe(
      'orders_amounts_valid',
    );
  });

  it('rejects a discount without a coupon', async () => {
    const insert = createOrder(db(), { discountMinor: 100, totalMinor: 1099 });
    expect(await violatedConstraint(insert)).toBe('orders_discount_requires_coupon');
  });

  it('rejects an incomplete coupon snapshot', async () => {
    const id = await couponId('cus_001', 'WELCOME10');
    expect(await violatedConstraint(createOrder(db(), { couponId: id }))).toBe(
      'orders_coupon_snapshot_complete',
    );
  });

  it('rejects at commit an order whose totals differ from the sum of its lines', async () => {
    const insert = db().transaction((tx) =>
      insertOrder(tx, { subtotalMinor: 1332, vatMinor: 266, totalMinor: 1598 }),
    );
    expect(await violatedConstraint(insert)).toBe('orders_totals_match_lines');
  });

  it('rejects at commit an order without lines', async () => {
    const insert = db().transaction((tx) => insertOrder(tx, {}, () => []));
    expect(await violatedConstraint(insert)).toBe('orders_have_lines');
  });

  it('rejects a later line change that breaks the order totals', async () => {
    const orderId = await createOrder(db());
    const update = db()
      .update(orderLines)
      .set({ lineVatMinor: 199, lineTotalMinor: 1198 })
      .where(eq(orderLines.orderId, orderId));
    expect(await violatedConstraint(update)).toBe('orders_totals_match_lines');
  });

  it('rejects deleting a line without adjusting the order totals', async () => {
    const orderId = await twoLineOrder();
    const remove = db()
      .delete(orderLines)
      .where(and(eq(orderLines.orderId, orderId), eq(orderLines.productId, 'prd_007')));
    expect(await violatedConstraint(remove)).toBe('orders_totals_match_lines');
  });

  it('rejects deleting the last line of an order', async () => {
    const orderId = await createOrder(db());
    const remove = db().delete(orderLines).where(eq(orderLines.orderId, orderId));
    expect(await violatedConstraint(remove)).toBe('orders_have_lines');
  });

  it('rejects adding a line to an existing order without adjusting its totals', async () => {
    const orderId = await createOrder(db());
    const add = db()
      .insert(orderLines)
      .values(lineValues(orderId, { productId: 'prd_007', productName: 'Notebook' }));
    expect(await violatedConstraint(add)).toBe('orders_totals_match_lines');
  });

  it('rejects changing order totals alone', async () => {
    const orderId = await createOrder(db());
    const update = db()
      .update(orders)
      .set({ vatMinor: 201, totalMinor: 1200 })
      .where(eq(orders.id, orderId));
    expect(await violatedConstraint(update)).toBe('orders_totals_match_lines');
  });

  it('rejects moving a line to another order (both orders are re-checked)', async () => {
    const source = await twoLineOrder();
    const target = await createOrder(db());
    // Give the target matching totals for the extra line, so only the source order is broken.
    const move = db().transaction(async (tx) => {
      await tx
        .update(orders)
        .set({ subtotalMinor: 1998, vatMinor: 400, totalMinor: 2398 })
        .where(eq(orders.id, target));
      await tx
        .update(orderLines)
        .set({ orderId: target })
        .where(and(eq(orderLines.orderId, source), eq(orderLines.productId, 'prd_007')));
    });
    expect(await violatedConstraint(move)).toBe('orders_totals_match_lines');
  });

  it('accepts line and total changes made together in one transaction', async () => {
    const orderId = await twoLineOrder();
    await db().transaction(async (tx) => {
      await tx
        .delete(orderLines)
        .where(and(eq(orderLines.orderId, orderId), eq(orderLines.productId, 'prd_007')));
      await tx
        .update(orders)
        .set({ subtotalMinor: 999, vatMinor: 200, totalMinor: 1199 })
        .where(eq(orders.id, orderId));
    });
    const lines = await db().select().from(orderLines).where(eq(orderLines.orderId, orderId));
    expect(lines.map((l) => l.productId)).toEqual(['prd_008']);
  });

  it('accepts a multi-line order whose totals match, and stores amounts beyond 32-bit range', async () => {
    await db()
      .insert(products)
      .values(
        ['big_1', 'big_2', 'big_3'].map((id) => ({
          id,
          name: id,
          shortDescription: '',
          inStock: 1000,
          allowSellingWhenOutOfStock: false,
          priceGbpMinor: 10_000_000,
        })),
      );
    // 3 lines × (10 000 000 × 99 = 990 000 000) = 2 970 000 000 > 2^31 − 1.
    const line = (orderId: string, productId: string) =>
      lineValues(orderId, {
        productId,
        productName: productId,
        unitPriceMinor: 10_000_000,
        quantity: 99,
        lineSubtotalMinor: 990_000_000,
        lineVatMinor: 198_000_000,
        lineTotalMinor: 1_188_000_000,
      });
    const orderId = await db().transaction((tx) =>
      insertOrder(
        tx,
        { subtotalMinor: 2_970_000_000, vatMinor: 594_000_000, totalMinor: 3_564_000_000 },
        (id) => [line(id, 'big_1'), line(id, 'big_2'), line(id, 'big_3')],
      ),
    );
    const [row] = await db()
      .select({ total: orders.totalMinor })
      .from(orders)
      .where(eq(orders.id, orderId));
    expect(row?.total).toBe(3_564_000_000);
  });
});

describe('order lines', () => {
  it('rejects the same product twice in one order', async () => {
    const insert = db().transaction((tx) =>
      insertOrder(tx, { subtotalMinor: 1998, vatMinor: 400, totalMinor: 2398 }, (id) => [
        lineValues(id),
        lineValues(id),
      ]),
    );
    expect(await violatedConstraint(insert)).toBe('order_lines_pkey');
  });

  // Line amounts are kept consistent with the quantity so only the range rule is violated.
  it.each([
    { quantity: 0, lineSubtotalMinor: 0, lineVatMinor: 0, lineTotalMinor: 0 },
    { quantity: 100, lineSubtotalMinor: 33_300, lineVatMinor: 6_660, lineTotalMinor: 39_960 },
  ])('rejects quantity $quantity', async (line) => {
    const insert = db().transaction((tx) => insertOrder(tx, {}, (id) => [lineValues(id, line)]));
    expect(await violatedConstraint(insert)).toBe('order_lines_quantity_range');
  });

  it('rejects more backordered units than ordered', async () => {
    const insert = db().transaction((tx) =>
      insertOrder(tx, {}, (id) => [lineValues(id, { backorderedQuantity: 4 })]),
    );
    expect(await violatedConstraint(insert)).toBe('order_lines_backordered_range');
  });

  it('rejects line arithmetic errors', async () => {
    const insert = db().transaction((tx) =>
      insertOrder(tx, {}, (id) => [
        lineValues(id, { lineSubtotalMinor: 1000, lineTotalMinor: 1200 }),
      ]),
    );
    expect(await violatedConstraint(insert)).toBe('order_lines_amounts_valid');
  });
});

describe('orders: status combinations', () => {
  const at = sql`now()`;

  it.each([
    { orderStatus: 'awaiting_payment', paymentStatus: 'pending' },
    { orderStatus: 'awaiting_payment', paymentStatus: 'failed' },
    { orderStatus: 'confirmed', paymentStatus: 'paid', paidAt: at },
    { orderStatus: 'cancelled', paymentStatus: 'expired', expiredAt: at, stockReleasedAt: at },
    { orderStatus: 'refunded', paymentStatus: 'refunded', paidAt: at, refundedAt: at },
  ] as const)('accepts $orderStatus / $paymentStatus', async (state) => {
    await expect(createOrder(db(), state)).resolves.toEqual(expect.any(String));
  });

  it.each([
    { orderStatus: 'confirmed', paymentStatus: 'pending' },
    { orderStatus: 'awaiting_payment', paymentStatus: 'paid', paidAt: at },
    { orderStatus: 'cancelled', paymentStatus: 'refunded', paidAt: at, refundedAt: at },
    { orderStatus: 'refunded', paymentStatus: 'paid', paidAt: at },
  ] as const)('rejects $orderStatus / $paymentStatus', async (state) => {
    expect(await violatedConstraint(createOrder(db(), state))).toBe('orders_status_pair_valid');
  });

  it.each([
    [{ orderStatus: 'confirmed', paymentStatus: 'paid' }, 'orders_paid_at_matches_status'],
    [
      { orderStatus: 'cancelled', paymentStatus: 'expired', expiredAt: at },
      'orders_expiry_fields_match_status',
    ],
    [{ paidAt: at }, 'orders_paid_at_matches_status'],
    [
      { orderStatus: 'refunded', paymentStatus: 'refunded', paidAt: at },
      'orders_refunded_at_matches_status',
    ],
  ] as const)(
    'rejects state %o without its required timestamps (%s)',
    async (state, constraint) => {
      expect(await violatedConstraint(createOrder(db(), state))).toBe(constraint);
    },
  );

  it('rejects an expiry deadline that is not after creation', async () => {
    expect(await violatedConstraint(createOrder(db(), { expiresAt: sql`now()` }))).toBe(
      'orders_expires_after_creation',
    );
  });
});

describe('payments, refunds, notifications', () => {
  it('records at most one successful payment per order', async () => {
    const orderId = await createOrder(db());
    const success = { orderId, outcome: 'succeeded', amountMinor: 1199, currency: 'GBP' } as const;
    await db().insert(paymentAttempts).values(success);
    expect(await violatedConstraint(db().insert(paymentAttempts).values(success))).toBe(
      'payment_attempts_one_success_per_order',
    );
  });

  it('requires a failure reason exactly for failed attempts', async () => {
    const orderId = await createOrder(db());
    const insert = db()
      .insert(paymentAttempts)
      .values({ orderId, outcome: 'failed', amountMinor: 1199, currency: 'GBP' });
    expect(await violatedConstraint(insert)).toBe(
      'payment_attempts_failure_reason_matches_outcome',
    );
  });

  it('allows one active refund per order, and a new one after a failure', async () => {
    const orderId = await createOrder(db());
    await db().insert(refunds).values({ orderId, amountMinor: 1199 });
    expect(
      await violatedConstraint(db().insert(refunds).values({ orderId, amountMinor: 1199 })),
    ).toBe('refunds_one_active_per_order');

    await db()
      .update(refunds)
      .set({ status: 'failed', failureReason: 'provider_unavailable', completedAt: sql`now()` })
      .where(eq(refunds.orderId, orderId));
    await expect(
      db().insert(refunds).values({ orderId, amountMinor: 1199 }),
    ).resolves.toBeDefined();
  });

  it('keeps one notification per order and type', async () => {
    const orderId = await createOrder(db());
    await db().insert(notifications).values({ orderId, type: 'order_confirmation' });
    expect(
      await violatedConstraint(
        db().insert(notifications).values({ orderId, type: 'order_confirmation' }),
      ),
    ).toBe('notifications_order_type_key');
  });
});
