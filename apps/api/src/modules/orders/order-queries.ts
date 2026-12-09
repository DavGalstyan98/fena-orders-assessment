import type { OrderAction, OrderDetail, OrderSummary } from '@fena/contracts';
import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';

import type { Executor } from '../../db/client.js';
import {
  customers,
  notifications,
  orderLines,
  orders,
  paymentAttempts,
  refunds,
} from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';

/** "alice@example.com" → "a***@example.com". The order page is reachable by URL alone. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** Actions allowed by the state machine (docs/DECISIONS.md, Statuses); the UI never hard-codes rules. */
export function availableActions(state: {
  readonly paymentStatus: (typeof orders.$inferSelect)['paymentStatus'];
  readonly withinPaymentWindow: boolean;
  readonly hasActiveRefund: boolean;
}): OrderAction[] {
  switch (state.paymentStatus) {
    case 'pending':
    case 'failed':
      return state.withinPaymentWindow ? ['pay'] : [];
    case 'paid':
      return state.hasActiveRefund ? [] : ['requestRefund'];
    case 'expired':
    case 'refunded':
      return [];
  }
}

const iso = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value ? value.toISOString() : null);

export async function getOrderDetail(db: Executor, orderId: string): Promise<OrderDetail> {
  const [order] = await db
    .select({
      order: orders,
      // Evaluated on the database clock, the same clock that set expires_at.
      withinPaymentWindow: sql<boolean>`${orders.expiresAt} > now()`,
    })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!order) throw new DomainError(404, 'ORDER_NOT_FOUND', 'Order not found');
  const o = order.order;

  // Sequential on purpose: callers pass a transaction, which is a single connection, and
  // node-postgres deprecates overlapping queries on one client (removed in pg 9).
  const lines = await db
    .select()
    .from(orderLines)
    .where(eq(orderLines.orderId, orderId))
    .orderBy(asc(orderLines.productId));
  const attempts = await db
    .select()
    .from(paymentAttempts)
    .where(eq(paymentAttempts.orderId, orderId))
    .orderBy(asc(paymentAttempts.createdAt), asc(paymentAttempts.id));
  const refundRows = await db
    .select()
    .from(refunds)
    .where(eq(refunds.orderId, orderId))
    .orderBy(desc(refunds.createdAt), desc(refunds.id))
    .limit(1);
  const notificationRows = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.orderId, orderId), eq(notifications.type, 'order_confirmation')));
  const refund = refundRows[0] ?? null;
  const notification = notificationRows[0] ?? null;

  return {
    id: o.id,
    createdAt: iso(o.createdAt),
    expiresAt: iso(o.expiresAt),
    orderStatus: o.orderStatus,
    paymentStatus: o.paymentStatus,
    customer: { name: o.customerName, maskedEmail: maskEmail(o.customerEmail) },
    deliveryCountry: o.deliveryCountry,
    currency: o.currency,
    vatRateBps: o.vatRateBps,
    coupon:
      o.couponCode !== null && o.couponDiscountBps !== null
        ? { code: o.couponCode, discountBps: o.couponDiscountBps }
        : null,
    lines: lines.map((line) => ({
      productId: line.productId,
      productName: line.productName,
      category: line.category,
      unitPriceMinor: line.unitPriceMinor,
      quantity: line.quantity,
      backorderedQuantity: line.backorderedQuantity,
      amounts: {
        subtotalMinor: line.lineSubtotalMinor,
        discountMinor: line.lineDiscountMinor,
        vatMinor: line.lineVatMinor,
        totalMinor: line.lineTotalMinor,
      },
    })),
    totals: {
      subtotalMinor: o.subtotalMinor,
      discountMinor: o.discountMinor,
      vatMinor: o.vatMinor,
      totalMinor: o.totalMinor,
    },
    paidAt: isoOrNull(o.paidAt),
    expiredAt: isoOrNull(o.expiredAt),
    refundedAt: isoOrNull(o.refundedAt),
    paymentAttempts: attempts.map((attempt) => ({
      id: attempt.id,
      outcome: attempt.outcome,
      failureReason: attempt.failureReason,
      amountMinor: attempt.amountMinor,
      createdAt: iso(attempt.createdAt),
    })),
    refund: refund
      ? {
          id: refund.id,
          status: refund.status,
          amountMinor: refund.amountMinor,
          failureReason: refund.failureReason,
          createdAt: iso(refund.createdAt),
          completedAt: isoOrNull(refund.completedAt),
        }
      : null,
    confirmationEmail: notification
      ? { status: notification.status, sentAt: isoOrNull(notification.sentAt) }
      : null,
    availableActions: availableActions({
      paymentStatus: o.paymentStatus,
      withinPaymentWindow: order.withinPaymentWindow,
      hasActiveRefund: refund !== null && refund.status !== 'failed',
    }),
  };
}

export async function searchOrders(
  db: Executor,
  query: { readonly email: string; readonly cursor?: string | undefined; readonly limit: number },
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const [customer] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(eq(sql`lower(${customers.email})`, query.email));
  if (!customer) {
    throw new DomainError(422, 'CUSTOMER_NOT_FOUND', 'No customer account exists for this email');
  }

  // Keyset pagination, newest first. The cursor row is resolved in SQL so timestamps keep their
  // full microsecond precision; a cursor belonging to another customer matches nothing.
  let after = undefined;
  if (query.cursor !== undefined) {
    const [cursorRow] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, query.cursor), eq(orders.customerId, customer.id)));
    if (!cursorRow) return { orders: [], nextCursor: null };
    const cursorCreatedAt = sql`(SELECT created_at FROM orders WHERE id = ${query.cursor})`;
    after = or(
      lt(orders.createdAt, cursorCreatedAt),
      and(eq(orders.createdAt, cursorCreatedAt), lt(orders.id, query.cursor)),
    );
  }

  const rows = await db
    .select({
      id: orders.id,
      createdAt: orders.createdAt,
      expiresAt: orders.expiresAt,
      orderStatus: orders.orderStatus,
      paymentStatus: orders.paymentStatus,
      currency: orders.currency,
      totalMinor: orders.totalMinor,
    })
    .from(orders)
    .where(and(eq(orders.customerId, customer.id), after))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(query.limit + 1);

  const page = rows.slice(0, query.limit);
  const counts =
    page.length === 0
      ? []
      : await db
          .select({
            orderId: orderLines.orderId,
            items: sql<number>`sum(${orderLines.quantity})::int`,
          })
          .from(orderLines)
          .where(
            inArray(
              orderLines.orderId,
              page.map((row) => row.id),
            ),
          )
          .groupBy(orderLines.orderId);
  const itemCount = new Map(counts.map((row) => [row.orderId, row.items]));

  return {
    orders: page.map((row) => ({
      ...row,
      createdAt: iso(row.createdAt),
      expiresAt: iso(row.expiresAt),
      itemCount: itemCount.get(row.id) ?? 0,
    })),
    nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
  };
}
