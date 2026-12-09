import { z } from 'zod';

import { categorySchema, countrySchema, currencySchema, minorUnitsSchema } from './money.js';
import { amountsSchema, emailSchema } from './quote.js';

export const ORDER_STATUSES = ['awaiting_payment', 'confirmed', 'cancelled', 'refunded'] as const;
export const PAYMENT_STATUSES = ['pending', 'failed', 'paid', 'expired', 'refunded'] as const;
export const PAYMENT_OUTCOMES = ['succeeded', 'failed'] as const;
export const PAYMENT_FAILURE_REASONS = ['card_declined', 'insufficient_funds'] as const;
export const REFUND_STATUSES = ['requested', 'succeeded', 'failed'] as const;
export const NOTIFICATION_STATUSES = ['pending', 'retrying', 'sent', 'failed'] as const;
export const ORDER_ACTIONS = ['pay', 'requestRefund'] as const;

export const orderStatusSchema = z.enum(ORDER_STATUSES);
export const paymentStatusSchema = z.enum(PAYMENT_STATUSES);
export const orderActionSchema = z.enum(ORDER_ACTIONS);

/** Required on every state-changing order request (RFC draft "Idempotency-Key"). */
export const idempotencyHeadersSchema = z.object({ 'idempotency-key': z.uuid() });
export const IDEMPOTENT_REPLAYED_HEADER = 'idempotent-replayed';

export const orderIdParamsSchema = z.strictObject({ orderId: z.uuid() });

const timestamp = z.iso.datetime();

export const orderLineSchema = z.object({
  productId: z.string(),
  productName: z.string(),
  category: categorySchema,
  unitPriceMinor: minorUnitsSchema,
  quantity: z.number().int(),
  backorderedQuantity: z.number().int(),
  amounts: amountsSchema,
});

export const paymentAttemptSchema = z.object({
  id: z.uuid(),
  outcome: z.enum(PAYMENT_OUTCOMES),
  failureReason: z.enum(PAYMENT_FAILURE_REASONS).nullable(),
  amountMinor: minorUnitsSchema,
  createdAt: timestamp,
});

/**
 * Everything the order page shows. Prices, VAT rate, coupon and customer details are snapshots
 * taken at creation; later catalogue or customer changes do not affect them.
 */
export const REFUND_FAILURE_REASONS = ['provider_declined', 'provider_unavailable'] as const;

export const refundSchema = z.object({
  id: z.uuid(),
  status: z.enum(REFUND_STATUSES),
  /** Always the paid order's total: refunds are full refunds, never a client-supplied amount. */
  amountMinor: minorUnitsSchema,
  failureReason: z.enum(REFUND_FAILURE_REASONS).nullable(),
  createdAt: timestamp,
  completedAt: timestamp.nullable(),
});

export const orderDetailSchema = z.object({
  id: z.uuid(),
  createdAt: timestamp,
  expiresAt: timestamp,
  orderStatus: orderStatusSchema,
  paymentStatus: paymentStatusSchema,
  /** Email is masked: the order URL is not proof of identity (no authentication in scope). */
  customer: z.object({ name: z.string(), maskedEmail: z.string() }),
  deliveryCountry: countrySchema,
  currency: currencySchema,
  vatRateBps: z.number().int(),
  coupon: z.object({ code: z.string(), discountBps: z.number().int() }).nullable(),
  lines: z.array(orderLineSchema),
  totals: amountsSchema,
  paidAt: timestamp.nullable(),
  expiredAt: timestamp.nullable(),
  refundedAt: timestamp.nullable(),
  paymentAttempts: z.array(paymentAttemptSchema),
  /** The latest refund; earlier ones can only be failed ones. */
  refund: refundSchema.nullable(),
  confirmationEmail: z
    .object({ status: z.enum(NOTIFICATION_STATUSES), sentAt: timestamp.nullable() })
    .nullable(),
  /** What the client may offer now; computed server-side from the state machine. */
  availableActions: z.array(orderActionSchema),
});

export const ORDER_LIST_MAX_LIMIT = 50;

/** POST, not GET: the email must not appear in URLs, access logs or browser history. */
export const orderSearchRequestSchema = z.strictObject({
  email: emailSchema,
  /** Id of the last order on the previous page. */
  cursor: z.uuid().optional(),
  limit: z.number().int().min(1).max(ORDER_LIST_MAX_LIMIT).default(20),
});

export const orderSummarySchema = z.object({
  id: z.uuid(),
  createdAt: timestamp,
  expiresAt: timestamp,
  orderStatus: orderStatusSchema,
  paymentStatus: paymentStatusSchema,
  currency: currencySchema,
  totalMinor: minorUnitsSchema,
  itemCount: z.number().int(),
});

export const orderSearchResponseSchema = z.object({
  orders: z.array(orderSummarySchema),
  nextCursor: z.uuid().nullable(),
});

export type OrderDetail = z.infer<typeof orderDetailSchema>;
export type OrderSummary = z.infer<typeof orderSummarySchema>;
export type OrderAction = z.infer<typeof orderActionSchema>;
export type OrderSearchRequest = z.input<typeof orderSearchRequestSchema>;
export type OrderSearchResponse = z.infer<typeof orderSearchResponseSchema>;

/** Body of POST /api/orders/:orderId/payment-attempts: the simulated payment provider's answer. */
export const paymentAttemptRequestSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('succeeded') }),
  z.strictObject({
    outcome: z.literal('failed'),
    failureReason: z.enum(PAYMENT_FAILURE_REASONS).default('card_declined'),
  }),
]);

/**
 * Response of POST /api/orders/:orderId/payment-attempts. `attempt` is the immutable record of
 * this request; `order` is the order's state when the response is sent. On an idempotent replay
 * `attempt` is the original attempt but `order` is re-read, so a replay never reports an
 * out-of-date order status.
 */
export const paymentAttemptResponseSchema = z.object({
  attempt: paymentAttemptSchema,
  order: orderDetailSchema,
});

export type PaymentAttemptRequest = z.output<typeof paymentAttemptRequestSchema>;
export type PaymentAttemptResponse = z.infer<typeof paymentAttemptResponseSchema>;
export type PaymentAttempt = z.infer<typeof paymentAttemptSchema>;

/** No fields: the amount is always the full paid total, taken from the order on the server. */
export const refundRequestSchema = z.strictObject({}).optional();

export const refundResponseSchema = z.object({
  refund: refundSchema,
  order: orderDetailSchema,
});
export type Refund = z.infer<typeof refundSchema>;
export type RefundResponse = z.infer<typeof refundResponseSchema>;
