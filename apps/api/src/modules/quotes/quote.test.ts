import * as contracts from '@fena/contracts';
import { quoteRequestSchema, quoteResponseSchema, type ParsedQuoteRequest } from '@fena/contracts';
import { describe, expect, it } from 'vitest';

import * as schema from '../../db/schema.js';
import type { products } from '../../db/schema.js';
import { buildQuote, type QuoteContext } from './quote.js';

const valid = { email: 'alice@example.com', items: [{ productId: 'prd_001', quantity: 1 }] };

describe('quote request validation', () => {
  it('normalises email and coupon code', () => {
    const parsed = quoteRequestSchema.parse({
      ...valid,
      email: '  Alice@Example.COM ',
      couponCode: ' welcome10 ',
    });
    expect(parsed.email).toBe('alice@example.com');
    expect(parsed.couponCode).toBe('WELCOME10');
  });

  it.each([
    ['no items', { ...valid, items: [] }],
    ['quantity 0', { ...valid, items: [{ productId: 'prd_001', quantity: 0 }] }],
    ['quantity 100', { ...valid, items: [{ productId: 'prd_001', quantity: 100 }] }],
    ['fractional quantity', { ...valid, items: [{ productId: 'prd_001', quantity: 1.5 }] }],
    [
      '51 lines',
      {
        ...valid,
        items: Array.from({ length: 51 }, (_, i) => ({ productId: `p${i}`, quantity: 1 })),
      },
    ],
    ['malformed email', { ...valid, email: 'not-an-email' }],
    ['missing email', { items: valid.items }],
    ['unknown key', { ...valid, discount: 50 }],
    [
      'client-supplied price',
      { ...valid, items: [{ productId: 'prd_001', quantity: 1, unitPriceMinor: 1 }] },
    ],
    ['empty coupon code', { ...valid, couponCode: '' }],
  ])('rejects %s', (_, body) => {
    expect(quoteRequestSchema.safeParse(body).success).toBe(false);
  });

  it('rejects duplicate products with the DUPLICATE_PRODUCT marker', () => {
    const result = quoteRequestSchema.safeParse({
      ...valid,
      items: [
        { productId: 'prd_001', quantity: 1 },
        { productId: 'prd_001', quantity: 2 },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ['items', 1, 'productId'],
        params: { errorCode: 'DUPLICATE_PRODUCT' },
      }),
    ]);
  });
});

describe('shared enumerations', () => {
  it('DB schema and HTTP contracts agree on countries, currencies, categories and limits', () => {
    expect(schema.COUNTRIES).toEqual(contracts.COUNTRIES);
    expect(schema.CURRENCIES).toEqual(contracts.CURRENCIES);
    expect(schema.CATEGORIES).toEqual(contracts.CATEGORIES);
    expect(schema.MAX_LINE_QUANTITY).toBe(contracts.MAX_LINE_QUANTITY);
    expect(schema.ORDER_STATUSES).toEqual(contracts.ORDER_STATUSES);
    expect(schema.PAYMENT_STATUSES).toEqual(contracts.PAYMENT_STATUSES);
    expect(schema.PAYMENT_OUTCOMES).toEqual(contracts.PAYMENT_OUTCOMES);
    expect(schema.PAYMENT_FAILURE_REASONS).toEqual(contracts.PAYMENT_FAILURE_REASONS);
    expect(schema.REFUND_STATUSES).toEqual(contracts.REFUND_STATUSES);
    expect(schema.NOTIFICATION_STATUSES).toEqual(contracts.NOTIFICATION_STATUSES);
  });
});

type ProductRow = typeof products.$inferSelect;
const product = (overrides: Partial<ProductRow>): ProductRow => ({
  id: 'p',
  name: 'Product',
  shortDescription: '',
  category: null,
  inStock: 10,
  allowSellingWhenOutOfStock: false,
  priceGbpMinor: 1000,
  priceEurMinor: 1200,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...overrides,
});

function context(rows: ProductRow[], currency: 'GBP' | 'EUR' = 'GBP'): QuoteContext {
  return {
    customer: { id: 'c', name: 'C', email: 'c@example.com', deliveryCountry: 'GB', currency },
    vatRateBps: 2000,
    products: new Map(rows.map((row) => [row.id, row])),
    coupon: null,
  };
}

const request = (items: ParsedQuoteRequest['items']): ParsedQuoteRequest => ({
  email: 'c@example.com',
  items,
});

describe('buildQuote', () => {
  it('records partial backorders and keeps the line purchasable', () => {
    const quote = buildQuote(
      context([product({ id: 'sleeve', inStock: 3, allowSellingWhenOutOfStock: true })]),
      request([{ productId: 'sleeve', quantity: 5 }]),
    );
    expect(quote.lines[0]).toMatchObject({ backorderedQuantity: 2, unavailableReason: null });
    expect(quote.canPlaceOrder).toBe(true);
  });

  it('flags unavailable lines, prices the rest per line, and gives no order totals', () => {
    const quote = buildQuote(
      context([
        product({ id: 'ok', priceGbpMinor: 1000 }),
        product({ id: 'eur-only', priceGbpMinor: null }),
        product({ id: 'scarce', inStock: 1 }),
      ]),
      request([
        { productId: 'ok', quantity: 1 },
        { productId: 'eur-only', quantity: 1 },
        { productId: 'scarce', quantity: 2 },
      ]),
    );
    expect(quote.lines.map((l) => l.unavailableReason)).toEqual([
      null,
      { code: 'NOT_PRICED_IN_CURRENCY' },
      { code: 'INSUFFICIENT_STOCK', available: 1 },
    ]);
    expect(quote.lines.map((l) => l.amounts === null)).toEqual([false, true, true]);
    expect(quote.lines[0]?.amounts).toEqual({
      subtotalMinor: 1000,
      discountMinor: 0,
      vatMinor: 200,
      totalMinor: 1200,
    });
    // A partial sum must never look like a payable amount.
    expect(quote.canPlaceOrder).toBe(false);
    expect(quote.totals).toBeNull();
    expect(
      quoteResponseSchema.safeParse({ ...quote, totals: quote.lines[0]?.amounts }).success,
    ).toBe(false);
  });

  it('treats negative (owed) stock as nothing on hand: the whole line is backordered', () => {
    const quote = buildQuote(
      context([product({ id: 'desk', inStock: -2, allowSellingWhenOutOfStock: true })]),
      request([{ productId: 'desk', quantity: 1 }]),
    );
    expect(quote.lines[0]).toMatchObject({ backorderedQuantity: 1, unavailableReason: null });
  });
});
