/**
 * Order creation. Runs inside the caller's transaction, which also
 * holds the idempotency key, so everything below commits or rolls back as one unit:
 * stock reservation, coupon reservation, the order with its snapshots and lines, and the
 * expiry job.
 *
 * Revalidation: the quote is rebuilt from rows locked in this transaction, so the price, stock,
 * coupon state and eligibility used are the current committed values and cannot change before
 * commit. Nothing computed by an earlier quote or sent by the client is trusted.
 *
 * Lock order, shared by every writer to avoid deadlocks:
 *   idempotency key → order → coupon → products (ascending id) → customer
 * Creation takes coupon then products; payment and expiry follow the same order.
 */
import type { ParsedQuoteRequest } from '@fena/contracts';
import { and, eq, or, sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';

import type { Tx } from '../../db/client.js';
import { customerCoupons, orderLines, orders, products } from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';
import { enqueue } from '../../jobs/enqueue.js';
import { ORDER_EXPIRE_QUEUE, type OrderExpireJob } from '../../jobs/queues.js';
import { buildQuote, loadQuoteContext } from '../quotes/quote.js';

export const PAYMENT_WINDOW = sql`interval '10 minutes'`;

export async function createOrder(
  tx: Tx,
  boss: PgBoss,
  request: ParsedQuoteRequest,
): Promise<{ orderId: string }> {
  const context = await loadQuoteContext(tx, request, { lock: true });
  const quote = buildQuote(context, request);

  if (!quote.canPlaceOrder) {
    const notPriced = quote.lines.filter(
      (l) => l.unavailableReason?.code === 'NOT_PRICED_IN_CURRENCY',
    );
    if (notPriced.length > 0) {
      throw new DomainError(
        422,
        'PRODUCT_NOT_AVAILABLE_IN_CURRENCY',
        `Some products are not sold in ${quote.currency}`,
        { productIds: notPriced.map((l) => l.productId) },
      );
    }
    throw new DomainError(409, 'INSUFFICIENT_STOCK', 'Not enough stock for some products', {
      items: quote.lines.flatMap((l) =>
        l.unavailableReason?.code === 'INSUFFICIENT_STOCK'
          ? [{ productId: l.productId, available: l.unavailableReason.available }]
          : [],
      ),
    });
  }

  // Reserve stock, in ascending product id (rows are already locked in that order). The WHERE
  // clause repeats the availability rule as a guard; the CHECK constraint is the last line.
  const sortedLines = [...quote.lines].sort((a, b) => (a.productId < b.productId ? -1 : 1));
  for (const line of sortedLines) {
    const updated = await tx
      .update(products)
      .set({ inStock: sql`${products.inStock} - ${line.quantity}`, updatedAt: sql`now()` })
      .where(
        and(
          eq(products.id, line.productId),
          or(
            sql`${products.inStock} >= ${line.quantity}`,
            eq(products.allowSellingWhenOutOfStock, true),
          ),
        ),
      )
      .returning({ id: products.id });
    if (updated.length !== 1)
      throw new Error(`stock guard failed for locked product ${line.productId}`);
  }

  const coupon = context.coupon;
  const [order] = await tx
    .insert(orders)
    .values({
      customerId: context.customer.id,
      customerEmail: context.customer.email,
      customerName: context.customer.name,
      deliveryCountry: quote.deliveryCountry,
      currency: quote.currency,
      vatRateBps: quote.vatRateBps,
      couponId: coupon?.id ?? null,
      couponCode: coupon?.code ?? null,
      couponDiscountBps: coupon?.discountBps ?? null,
      ...quote.totals,
      orderStatus: 'awaiting_payment',
      paymentStatus: 'pending',
      // Database clock, like every later expiry comparison.
      expiresAt: sql`now() + ${PAYMENT_WINDOW}`,
    })
    .returning({ id: orders.id, expiresAt: orders.expiresAt });
  if (!order) throw new Error('order insert returned no row');

  await tx.insert(orderLines).values(
    quote.lines.map((line) => {
      if (line.unitPriceMinor === null || line.amounts === null) {
        throw new Error(`line ${line.productId} has no price after availability check`);
      }
      return {
        orderId: order.id,
        productId: line.productId,
        productName: line.name,
        category: line.category,
        unitPriceMinor: line.unitPriceMinor,
        quantity: line.quantity,
        backorderedQuantity: line.backorderedQuantity,
        lineSubtotalMinor: line.amounts.subtotalMinor,
        lineDiscountMinor: line.amounts.discountMinor,
        lineVatMinor: line.amounts.vatMinor,
        lineTotalMinor: line.amounts.totalMinor,
      };
    }),
  );

  if (coupon) {
    // The row is locked and was checked by buildQuote; the guard makes a lost race impossible
    // to miss even if that ever changed.
    const reserved = await tx
      .update(customerCoupons)
      .set({ status: 'reserved', orderId: order.id, updatedAt: sql`now()` })
      .where(
        and(
          eq(customerCoupons.id, coupon.id),
          eq(customerCoupons.status, 'available'),
          eq(customerCoupons.expired, false),
        ),
      )
      .returning({ id: customerCoupons.id });
    if (reserved.length !== 1) {
      throw new DomainError(409, 'COUPON_IN_USE', 'This coupon is no longer available');
    }
  }

  const job: OrderExpireJob = { orderId: order.id };
  // JS Dates drop the microseconds of expires_at; one second of margin ensures the job never
  // runs before the deadline it enforces (the handler's guard would then do nothing).
  const startAfter = new Date(order.expiresAt.getTime() + 1000);
  const jobId = await enqueue(boss, tx, ORDER_EXPIRE_QUEUE, job, { startAfter });
  if (jobId === null) throw new Error(`expiry job for order ${order.id} was not created`);

  return { orderId: order.id };
}
