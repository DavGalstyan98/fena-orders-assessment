import { z } from 'zod';

import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from './catalog.js';
import { categorySchema, countrySchema, currencySchema, minorUnitsSchema } from './money.js';

export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** Normalised (trimmed, upper-case) coupon code. */
export const couponCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{1,32}$/, 'Coupon codes contain 1–32 letters, digits, - or _');

export const orderItemSchema = z.strictObject({
  productId: z.string().min(1).max(64),
  quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
});

/** Issue params carrying a specific error code through validation (see API error handler). */
export const DUPLICATE_PRODUCT_PARAMS = { errorCode: 'DUPLICATE_PRODUCT' } as const;

export const orderItemsSchema = z
  .array(orderItemSchema)
  .min(1)
  .max(MAX_ORDER_LINES)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.productId)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'productId'],
          message: `Product ${item.productId} appears more than once; combine the quantities`,
          params: DUPLICATE_PRODUCT_PARAMS,
        });
      }
      seen.add(item.productId);
    });
  });

/** Body of POST /api/quotes (and POST /api/orders). */
export const quoteRequestSchema = z.strictObject({
  email: emailSchema,
  items: orderItemsSchema,
  couponCode: couponCodeSchema.optional(),
});

export type QuoteRequest = z.input<typeof quoteRequestSchema>;
export type ParsedQuoteRequest = z.output<typeof quoteRequestSchema>;

export const amountsSchema = z.object({
  subtotalMinor: minorUnitsSchema,
  discountMinor: minorUnitsSchema,
  vatMinor: minorUnitsSchema,
  totalMinor: minorUnitsSchema,
});

export const unavailableReasonSchema = z.discriminatedUnion('code', [
  z.object({ code: z.literal('NOT_PRICED_IN_CURRENCY') }),
  z.object({ code: z.literal('INSUFFICIENT_STOCK'), available: z.number().int().min(0) }),
]);

export const quoteLineSchema = z.object({
  productId: z.string(),
  name: z.string(),
  category: categorySchema,
  quantity: z.number().int(),
  /** Null when the line cannot be bought (see `unavailableReason`). */
  unitPriceMinor: minorUnitsSchema.nullable(),
  backorderedQuantity: z.number().int().min(0),
  discountEligible: z.boolean(),
  amounts: amountsSchema.nullable(),
  unavailableReason: unavailableReasonSchema.nullable(),
});

const quoteBase = {
  currency: currencySchema,
  deliveryCountry: countrySchema,
  vatRateBps: z.number().int(),
  coupon: z
    .object({ code: z.string(), discountBps: z.number().int(), category: categorySchema })
    .nullable(),
  lines: z.array(quoteLineSchema),
};

/**
 * Discriminated on `canPlaceOrder`. Order totals exist only when every line can be bought:
 * if any line is unavailable, `totals` is null, so a client cannot present a partial sum as the
 * payable amount. Per-line amounts are still given for the lines that can be bought.
 */
export const quoteResponseSchema = z.discriminatedUnion('canPlaceOrder', [
  z.object({ ...quoteBase, canPlaceOrder: z.literal(true), totals: amountsSchema }),
  z.object({ ...quoteBase, canPlaceOrder: z.literal(false), totals: z.null() }),
]);

export type Amounts = z.infer<typeof amountsSchema>;
export type QuoteLine = z.infer<typeof quoteLineSchema>;
export type QuoteResponse = z.infer<typeof quoteResponseSchema>;
export type UnavailableReason = z.infer<typeof unavailableReasonSchema>;
