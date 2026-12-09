import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { MAX_LINE_QUANTITY, MAX_UNIT_PRICE_MINOR } from '../../db/schema.js';
import { priceOrder, roundHalfUpDiv, type PricingLineInput } from './pricing.js';

const GB = 2000;
const IE = 2300;
const line = (overrides: Partial<PricingLineInput> = {}): PricingLineInput => ({
  productId: 'p',
  category: null,
  unitPriceMinor: 333,
  quantity: 3,
  ...overrides,
});

describe('roundHalfUpDiv', () => {
  it.each([
    [2, 10, 0], // 0.2
    [5, 10, 1], // 0.5 → up
    [6, 10, 1], // 0.6
    [15, 10, 2], // 1.5 → up
    [24, 10, 2], // 2.4
    [1_248_750, 10_000, 125], // 124.875
    [0, 10_000, 0],
  ])('%i / %i = %i', (n, d, expected) => {
    expect(roundHalfUpDiv(n, d)).toBe(expected);
  });

  it('rejects negative, fractional and unsafe inputs instead of guessing', () => {
    expect(() => roundHalfUpDiv(-1, 10)).toThrow(RangeError);
    expect(() => roundHalfUpDiv(1.5, 10)).toThrow(RangeError);
    expect(() => roundHalfUpDiv(Number.MAX_SAFE_INTEGER, 10)).toThrow(RangeError);
    expect(() => roundHalfUpDiv(1, 0)).toThrow(RangeError);
  });
});

describe('priceOrder — worked examples on the seed data', () => {
  it('GB, 10 % coupon on all lines — mug × 3 = £10.79', () => {
    expect(priceOrder([line()], GB, { discountBps: 1000, category: null }).totals).toEqual({
      subtotalMinor: 999,
      discountMinor: 100,
      vatMinor: 180,
      totalMinor: 1079,
    });
  });

  it('IE 23 %, 12.5 % coupon — 1197 − 150 = 1047, VAT 240.81 → 241, total €12.88', () => {
    expect(
      priceOrder([line({ unitPriceMinor: 399 })], IE, { discountBps: 1250, category: null }).totals,
    ).toEqual({ subtotalMinor: 1197, discountMinor: 150, vatMinor: 241, totalMinor: 1288 });
  });

  it('sub-penny VAT rounds per line (0.2 → 0, 0.6 → 1)', () => {
    expect(priceOrder([line({ unitPriceMinor: 1, quantity: 1 })], GB, null).totals.vatMinor).toBe(
      0,
    );
    expect(priceOrder([line({ unitPriceMinor: 1, quantity: 3 })], GB, null).totals.vatMinor).toBe(
      1,
    );
  });

  it('category coupon discounts only matching lines', () => {
    const result = priceOrder(
      [
        line({ productId: 'table', category: 'furniture', unitPriceMinor: 49_999, quantity: 1 }),
        line({ productId: 'phones', category: 'electronics', unitPriceMinor: 12_999, quantity: 1 }),
      ],
      GB,
      { discountBps: 2000, category: 'furniture' },
    );
    expect(result.lines).toEqual([
      {
        productId: 'table',
        discountEligible: true,
        subtotalMinor: 49_999,
        discountMinor: 10_000,
        vatMinor: 8_000,
        totalMinor: 47_999,
      },
      {
        productId: 'phones',
        discountEligible: false,
        subtotalMinor: 12_999,
        discountMinor: 0,
        vatMinor: 2_600,
        totalMinor: 15_599,
      },
    ]);
    expect(result.totals).toEqual({
      subtotalMinor: 62_998,
      discountMinor: 10_000,
      vatMinor: 10_600,
      totalMinor: 63_598,
    });
  });

  it('100 % coupon gives a zero-total order with zero VAT', () => {
    expect(
      priceOrder([line({ unitPriceMinor: 18_999, quantity: 1 })], IE, {
        discountBps: 10_000,
        category: null,
      }).totals,
    ).toEqual({ subtotalMinor: 18_999, discountMinor: 18_999, vatMinor: 0, totalMinor: 0 });
  });

  it('VAT follows the delivery country, not the currency (GB rate on EUR prices)', () => {
    expect(
      priceOrder([line({ unitPriceMinor: 14_999, quantity: 1 })], GB, {
        discountBps: 1000,
        category: null,
      }).totals,
    ).toEqual({ subtotalMinor: 14_999, discountMinor: 1_500, vatMinor: 2_700, totalMinor: 16_199 });
  });

  it('a product without a category is not discounted by a category coupon', () => {
    const result = priceOrder([line({ category: null })], GB, {
      discountBps: 1500,
      category: 'electronics',
    });
    expect(result.lines[0]?.discountEligible).toBe(false);
    expect(result.totals.discountMinor).toBe(0);
  });

  it('rejects invalid VAT, coupon and line inputs', () => {
    expect(() => priceOrder([line()], -1, null)).toThrow(RangeError);
    expect(() => priceOrder([line()], GB, { discountBps: 0, category: null })).toThrow(RangeError);
    expect(() => priceOrder([line()], GB, { discountBps: 10_001, category: null })).toThrow(
      RangeError,
    );
    expect(() => priceOrder([line({ quantity: 0 })], GB, null)).toThrow(RangeError);
    expect(() => priceOrder([line({ unitPriceMinor: 9.99 })], GB, null)).toThrow(RangeError);
  });
});

/** Independent reference implementation in BigInt, used as an oracle. */
function referenceHalfUp(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  return (numerator % denominator) * 2n >= denominator ? quotient + 1n : quotient;
}

describe('priceOrder — properties', () => {
  const lineArb = fc.record({
    productId: fc.uuid(),
    category: fc.constantFrom('furniture' as const, 'electronics' as const, null),
    unitPriceMinor: fc.integer({ min: 0, max: MAX_UNIT_PRICE_MINOR }),
    quantity: fc.integer({ min: 1, max: MAX_LINE_QUANTITY }),
  });
  const couponArb = fc.option(
    fc.record({
      discountBps: fc.integer({ min: 1, max: 10_000 }),
      category: fc.constantFrom('furniture' as const, 'electronics' as const, null),
    }),
    { nil: null },
  );

  it('matches the BigInt reference and keeps every invariant, for any valid order', () => {
    fc.assert(
      fc.property(
        fc.array(lineArb, { minLength: 1, maxLength: 50 }),
        fc.constantFrom(GB, IE, 0, 10_000),
        couponArb,
        (lines, vatRateBps, coupon) => {
          const result = priceOrder(lines, vatRateBps, coupon);

          lines.forEach((input, index) => {
            const out = result.lines[index];
            if (!out) throw new Error('missing line');
            const subtotal = BigInt(input.unitPriceMinor) * BigInt(input.quantity);
            const eligible =
              coupon !== null && (coupon.category === null || coupon.category === input.category);
            const discount = eligible
              ? referenceHalfUp(subtotal * BigInt(coupon.discountBps), 10_000n)
              : 0n;
            const vat = referenceHalfUp((subtotal - discount) * BigInt(vatRateBps), 10_000n);
            expect(out).toEqual({
              productId: input.productId,
              discountEligible: eligible,
              subtotalMinor: Number(subtotal),
              discountMinor: Number(discount),
              vatMinor: Number(vat),
              totalMinor: Number(subtotal - discount + vat),
            });
          });

          const sum = (pick: (l: (typeof result.lines)[number]) => number) =>
            result.lines.reduce((acc, l) => acc + pick(l), 0);
          expect(result.totals).toEqual({
            subtotalMinor: sum((l) => l.subtotalMinor),
            discountMinor: sum((l) => l.discountMinor),
            vatMinor: sum((l) => l.vatMinor),
            totalMinor: sum((l) => l.totalMinor),
          });
          expect(result.totals.discountMinor).toBeLessThanOrEqual(result.totals.subtotalMinor);
          expect(Number.isSafeInteger(result.totals.totalMinor)).toBe(true);
        },
      ),
      { seed: 20261209, numRuns: 500 },
    );
  });
});
