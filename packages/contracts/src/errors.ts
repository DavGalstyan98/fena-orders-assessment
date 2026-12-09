import { z } from 'zod';

/** Stable, machine-readable error codes. Clients branch on `code`, never on `title`/`detail`. */
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'DUPLICATE_PRODUCT',
  'NOT_FOUND',
  'CUSTOMER_NOT_FOUND',
  'PRODUCT_NOT_FOUND',
  'UNSUPPORTED_DELIVERY_COUNTRY',
  'COUPON_NOT_FOUND',
  'COUPON_EXPIRED',
  'COUPON_ALREADY_USED',
  'COUPON_IN_USE',
  'COUPON_NOT_APPLICABLE',
  'PRODUCT_NOT_AVAILABLE_IN_CURRENCY',
  'INSUFFICIENT_STOCK',
  'IDEMPOTENCY_KEY_REUSED',
  'ORDER_NOT_FOUND',
  'ORDER_ALREADY_PAID',
  'ORDER_EXPIRED',
  'ORDER_REFUNDED',
  'ORDER_NOT_PAID',
  'REFUND_ALREADY_REQUESTED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** RFC 9457 problem details, extended with `code` and optional structured `details`. */
export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.enum(ERROR_CODES),
  detail: z.string().optional(),
  details: z.unknown().optional(),
});

export type Problem = z.infer<typeof problemSchema>;
