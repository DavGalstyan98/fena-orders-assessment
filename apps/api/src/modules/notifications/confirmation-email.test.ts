import { describe, expect, it } from 'vitest';

import {
  type ConfirmationSnapshot,
  formatBps,
  formatMoney,
  renderConfirmationEmail,
} from './confirmation-email.js';
import { safeErrorMessage } from './send-notification.js';

const snapshot: ConfirmationSnapshot = {
  orderId: '0b7c1e2a-1111-4222-8333-944455556666',
  customerName: 'Alice <Taylor> & Co',
  customerEmail: 'alice@example.com',
  deliveryCountry: 'GB',
  currency: 'GBP',
  vatRateBps: 2000,
  couponCode: 'WELCOME10',
  couponDiscountBps: 1000,
  paidAt: new Date('2026-12-09T10:15:30Z'),
  lines: [
    {
      productName: 'Ceramic Mug',
      quantity: 3,
      backorderedQuantity: 0,
      unitPriceMinor: 333,
      lineTotalMinor: 1079,
    },
    {
      productName: 'Laptop Sleeve',
      quantity: 5,
      backorderedQuantity: 2,
      unitPriceMinor: 2499,
      lineTotalMinor: 13_495,
    },
  ],
  subtotalMinor: 13_494,
  discountMinor: 1_349,
  vatMinor: 2_429,
  totalMinor: 14_574,
};

describe('formatMoney / formatBps', () => {
  it.each([
    [0, 'GBP', '£0.00'],
    [5, 'GBP', '£0.05'],
    [1079, 'GBP', '£10.79'],
    [1288, 'EUR', '€12.88'],
    [356_400_000_000, 'GBP', '£3,564,000,000.00'],
  ] as const)('%i %s → %s (no floating-point step)', (minor, currency, expected) => {
    expect(formatMoney(minor, currency)).toBe(expected);
  });

  it.each([
    [2000, '20%'],
    [2300, '23%'],
    [1250, '12.5%'],
    [10_000, '100%'],
  ])('%i bps → %s', (bps, expected) => {
    expect(formatBps(bps)).toBe(expected);
  });
});

describe('renderConfirmationEmail', () => {
  it('states every line, the discount, VAT and total from the snapshot (plain text)', () => {
    const { subject, text } = renderConfirmationEmail(snapshot);
    expect(subject).toBe('Order 0B7C1E2A confirmed: £145.74');
    expect(text).toBe(
      [
        'Hello Alice <Taylor> & Co,',
        '',
        'Thank you for your order. Your payment was received on 2026-12-09 10:15 UTC.',
        '',
        'Order 0B7C1E2A (0b7c1e2a-1111-4222-8333-944455556666)',
        'Delivery country: United Kingdom',
        '',
        '3 × Ceramic Mug @ £3.33 excl. VAT = £10.79 incl. VAT',
        '5 × Laptop Sleeve @ £24.99 excl. VAT = £134.95 incl. VAT',
        '    (2 of 5 on backorder, shipped when back in stock)',
        '',
        'Subtotal (excl. VAT): £134.94',
        'Discount (WELCOME10, 10%): -£13.49',
        'VAT (20%): £24.29',
        'Total paid: £145.74',
        '',
        'Prices are in GBP. VAT is charged on the price after discount.',
      ].join('\n'),
    );
  });

  it('escapes customer-controlled text in HTML and omits the discount row without a coupon', () => {
    const { html } = renderConfirmationEmail({
      ...snapshot,
      couponCode: null,
      couponDiscountBps: null,
      discountMinor: 0,
      currency: 'EUR',
      deliveryCountry: 'IE',
      vatRateBps: 2300,
    });
    expect(html).toContain('Hello Alice &lt;Taylor&gt; &amp; Co,');
    expect(html).not.toContain('<Taylor>');
    expect(html).not.toContain('Discount');
    expect(html).toContain('VAT (23%)');
    expect(html).toContain('Delivery country: Ireland');
    expect(html).toContain('€145.74');
  });
});

describe('safeErrorMessage', () => {
  it('removes email addresses and bounds the length', () => {
    const error = Object.assign(
      new Error(
        "Can't send mail - all recipients were rejected: 451 <alice@example.com>: try later",
      ),
      {
        code: 'EENVELOPE',
      },
    );
    expect(safeErrorMessage(error)).toBe(
      "EENVELOPE: Can't send mail - all recipients were rejected: 451 <[email]>: try later",
    );
    expect(safeErrorMessage(new Error('x'.repeat(2000)))).toHaveLength(500);
  });
});
