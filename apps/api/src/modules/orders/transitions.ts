/**
 * Payment and expiry transitions (docs/DECISIONS.md, Statuses). Each runs in the caller's transaction
 * and touches exactly one order, so a transaction never holds locks on two orders.
 *
 * Lock order (same as order creation): order → coupon → products (ascending id) → customer.
 *
 * Deadline: both transitions compare `expires_at` with `clock_timestamp()` (the database clock at
 * the moment of the statement, after the order row lock is held), not `now()` (the transaction
 * start time). Payment requires `expires_at > clock`, expiry requires `expires_at <= clock`, so at
 * any instant exactly one of them is allowed, regardless of whether the worker has run. Each is a
 * guarded UPDATE on the locked row, so each can succeed at most once; every side effect (stock,
 * coupon, counters, notification, job) happens only when that UPDATE returned the row.
 */
import type { PaymentAttemptRequest } from '@fena/contracts';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';

import type { Tx } from '../../db/client.js';
import {
  customerCoupons,
  customers,
  notifications,
  orderLines,
  orders,
  paymentAttempts,
  products,
} from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';
import { enqueue } from '../../jobs/enqueue.js';
import { EMAIL_SEND_QUEUE, type EmailSendJob } from '../../jobs/queues.js';

const UNPAID = ['pending', 'failed'] as const;

async function lockOrder(tx: Tx, orderId: string) {
  const [order] = await tx
    .select({
      id: orders.id,
      customerId: orders.customerId,
      couponId: orders.couponId,
      paymentStatus: orders.paymentStatus,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .for('update');
  return order;
}

/**
 * Expiry. Returns true if this call expired the order, false if it was not expirable (already paid,
 * already expired, or not yet due). Safe to call any number of times, from anywhere.
 */
export async function expireOrder(tx: Tx, orderId: string): Promise<boolean> {
  const order = await lockOrder(tx, orderId);
  if (!order) return false;

  const [expired] = await tx
    .update(orders)
    .set({
      orderStatus: 'cancelled',
      paymentStatus: 'expired',
      expiredAt: sql`clock_timestamp()`,
      stockReleasedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(orders.id, orderId),
        inArray(orders.paymentStatus, UNPAID),
        sql`${orders.expiresAt} <= clock_timestamp()`,
      ),
    )
    .returning({ id: orders.id });
  if (!expired) return false;

  if (order.couponId !== null) {
    await tx
      .update(customerCoupons)
      .set({ status: 'available', orderId: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(customerCoupons.id, order.couponId),
          eq(customerCoupons.status, 'reserved'),
          eq(customerCoupons.orderId, orderId),
        ),
      );
  }

  // Lock the products in ascending id before changing them (same order as order creation).
  const lines = await tx
    .select({ productId: orderLines.productId, quantity: orderLines.quantity })
    .from(orderLines)
    .where(eq(orderLines.orderId, orderId))
    .orderBy(asc(orderLines.productId));
  await tx
    .select({ id: products.id })
    .from(products)
    .where(
      inArray(
        products.id,
        lines.map((line) => line.productId),
      ),
    )
    .orderBy(asc(products.id))
    .for('no key update');
  for (const line of lines) {
    await tx
      .update(products)
      .set({ inStock: sql`${products.inStock} + ${line.quantity}`, updatedAt: sql`now()` })
      .where(eq(products.id, line.productId));
  }

  await tx
    .update(customers)
    .set({
      abandonedOrdersCount: sql`${customers.abandonedOrdersCount} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(customers.id, order.customerId));
  return true;
}

export interface PaymentResult {
  readonly attemptId: string;
}

/**
 * Payment. Records a simulated payment attempt. Throws DomainError for any state in which paying is
 * not allowed; `ORDER_EXPIRED` for an unpaid order past its deadline (the caller then expires it
 * in its own transaction, because this transaction rolls back).
 */
export async function attemptPayment(
  tx: Tx,
  boss: PgBoss,
  orderId: string,
  request: PaymentAttemptRequest,
): Promise<PaymentResult> {
  const order = await lockOrder(tx, orderId);
  if (!order) throw new DomainError(404, 'ORDER_NOT_FOUND', 'Order not found');
  switch (order.paymentStatus) {
    case 'paid':
      throw new DomainError(409, 'ORDER_ALREADY_PAID', 'This order has already been paid');
    case 'expired':
      throw new DomainError(409, 'ORDER_EXPIRED', 'The payment window for this order has closed');
    case 'refunded':
      throw new DomainError(409, 'ORDER_REFUNDED', 'This order has been refunded');
    case 'pending':
    case 'failed':
      break;
  }

  const succeeded = request.outcome === 'succeeded';
  const [updated] = await tx
    .update(orders)
    .set(
      succeeded
        ? {
            orderStatus: 'confirmed',
            paymentStatus: 'paid',
            paidAt: sql`clock_timestamp()`,
            updatedAt: sql`clock_timestamp()`,
          }
        : { paymentStatus: 'failed', updatedAt: sql`clock_timestamp()` },
    )
    .where(
      and(
        eq(orders.id, orderId),
        inArray(orders.paymentStatus, UNPAID),
        sql`${orders.expiresAt} > clock_timestamp()`,
      ),
    )
    .returning({ id: orders.id });
  if (!updated) {
    // Row is locked and unpaid, so the only failing condition is the deadline.
    throw new DomainError(409, 'ORDER_EXPIRED', 'The payment window for this order has closed');
  }

  const [attempt] = await tx
    .insert(paymentAttempts)
    .values({
      orderId,
      outcome: request.outcome,
      failureReason: request.outcome === 'failed' ? request.failureReason : null,
      amountMinor: order.totalMinor,
      currency: order.currency,
    })
    .returning({ id: paymentAttempts.id });
  if (!attempt) throw new Error('payment attempt insert returned no row');
  if (!succeeded) return { attemptId: attempt.id };

  if (order.couponId !== null) {
    // A coupon marked expired while reserved is still honoured (price agreed at order time).
    const consumed = await tx
      .update(customerCoupons)
      .set({ status: 'consumed', consumedAt: sql`now()`, updatedAt: sql`now()` })
      .where(
        and(
          eq(customerCoupons.id, order.couponId),
          eq(customerCoupons.status, 'reserved'),
          eq(customerCoupons.orderId, orderId),
        ),
      )
      .returning({ id: customerCoupons.id });
    if (consumed.length !== 1) {
      throw new Error(`invariant violated: coupon of order ${orderId} is not reserved by it`);
    }
  }

  await tx
    .update(customers)
    .set({
      completedOrdersCount: sql`${customers.completedOrdersCount} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(customers.id, order.customerId));

  // The email is sent later by the worker; payment never waits for it.
  const [notification] = await tx
    .insert(notifications)
    .values({ orderId, type: 'order_confirmation' })
    .returning({ id: notifications.id });
  if (!notification) throw new Error('notification insert returned no row');
  const job: EmailSendJob = { notificationId: notification.id };
  await enqueue(boss, tx, EMAIL_SEND_QUEUE, job);

  return { attemptId: attempt.id };
}
