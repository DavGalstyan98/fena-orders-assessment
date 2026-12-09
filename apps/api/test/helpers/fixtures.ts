import { sql } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';

import type { Database, Tx } from '../../src/db/client.js';
import { orderLines, orders } from '../../src/db/schema.js';

/** Insert shapes that also accept SQL expressions (e.g. DB-clock timestamps). */
type OrderInsert = PgInsertValue<typeof orders>;
type LineInsert = PgInsertValue<typeof orderLines>;

/**
 * A valid unpaid order for seeded customer cus_001 (GB/GBP): Ceramic Mug × 3, no coupon.
 * 333 × 3 = 999; VAT 20 % = 199.8 → 200; total 1199.
 */
export function orderValues(overrides: Partial<OrderInsert> = {}): OrderInsert {
  return {
    customerId: 'cus_001',
    customerEmail: 'alice@example.com',
    customerName: 'Alice Taylor',
    deliveryCountry: 'GB',
    currency: 'GBP',
    vatRateBps: 2000,
    subtotalMinor: 999,
    discountMinor: 0,
    vatMinor: 200,
    totalMinor: 1199,
    orderStatus: 'awaiting_payment',
    paymentStatus: 'pending',
    expiresAt: sql`now() + interval '10 minutes'`,
    ...overrides,
  };
}

export function lineValues(orderId: string, overrides: Partial<LineInsert> = {}): LineInsert {
  return {
    orderId,
    productId: 'prd_008',
    productName: 'Ceramic Mug',
    category: null,
    unitPriceMinor: 333,
    quantity: 3,
    lineSubtotalMinor: 999,
    lineDiscountMinor: 0,
    lineVatMinor: 200,
    lineTotalMinor: 1199,
    ...overrides,
  };
}

/** Inserts an order and, unless `lines` is empty, its lines in the caller's transaction. */
export async function insertOrder(
  tx: Tx,
  overrides: Partial<OrderInsert> = {},
  lines?: (orderId: string) => LineInsert[],
): Promise<string> {
  const [order] = await tx
    .insert(orders)
    .values(orderValues(overrides))
    .returning({ id: orders.id });
  if (!order) throw new Error('order insert returned no row');
  const lineRows = lines ? lines(order.id) : [lineValues(order.id)];
  if (lineRows.length > 0) await tx.insert(orderLines).values(lineRows);
  return order.id;
}

/** Commits a valid order with its line and returns its id. */
export function createOrder(db: Database, overrides: Partial<OrderInsert> = {}): Promise<string> {
  return db.transaction((tx) => insertOrder(tx, overrides));
}
