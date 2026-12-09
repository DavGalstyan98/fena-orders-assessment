import { describe, expect, it } from 'vitest';

import {
  customersFileSchema,
  loadSeedData,
  percentageToBps,
  productsFileSchema,
} from './seed-data.js';

const customer = {
  id: 'c1',
  name: 'Test',
  email: 'test@example.com',
  deliveryCountry: 'GB',
  orderCurrency: 'GBP',
  completedOrdersCount: 0,
  abandonedOrdersCount: 0,
  discountCoupons: [],
};

const product = {
  id: 'p1',
  name: 'Thing',
  shortDescription: '',
  inStock: 1,
  allowSellingWhenOutOfStock: false,
  category: null,
  priceList: { gbpMinor: 100 },
};

describe('seed files', () => {
  it('validate against the original data structures', async () => {
    const data = await loadSeedData();
    expect(data.customers).toHaveLength(6);
    expect(data.products).toHaveLength(12);
  });
});

describe('percentageToBps', () => {
  it.each([
    [10, 1000],
    [12.5, 1250],
    [0.01, 1],
    [100, 10000],
  ])('%d %% → %d bps', (percentage, bps) => {
    expect(percentageToBps(percentage)).toBe(bps);
  });

  it.each([0, -5, 100.01, 12.345])('rejects %d %%', (percentage) => {
    expect(() => percentageToBps(percentage)).toThrow(RangeError);
  });
});

describe('seed validation rejects inconsistent input', () => {
  it('duplicate emails differing only in case', () => {
    const result = customersFileSchema.safeParse([
      customer,
      { ...customer, id: 'c2', email: 'TEST@example.com' },
    ]);
    expect(result.success).toBe(false);
  });

  it('duplicate coupon codes for one customer after normalisation', () => {
    const coupon = { code: 'SAVE', expired: false, discountPercentage: 5, category: null };
    const result = customersFileSchema.safeParse([
      { ...customer, discountCoupons: [coupon, { ...coupon, code: ' save ' }] },
    ]);
    expect(result.success).toBe(false);
  });

  it('unknown fields, unsupported countries and currencies', () => {
    expect(customersFileSchema.safeParse([{ ...customer, vip: true }]).success).toBe(false);
    expect(customersFileSchema.safeParse([{ ...customer, deliveryCountry: 'FR' }]).success).toBe(
      false,
    );
    expect(customersFileSchema.safeParse([{ ...customer, orderCurrency: 'USD' }]).success).toBe(
      false,
    );
  });

  it('negative stock on a product that cannot be backordered', () => {
    expect(productsFileSchema.safeParse([{ ...product, inStock: -1 }]).success).toBe(false);
    expect(
      productsFileSchema.safeParse([{ ...product, inStock: -1, allowSellingWhenOutOfStock: true }])
        .success,
    ).toBe(true);
  });

  it('non-integer or negative prices', () => {
    expect(
      productsFileSchema.safeParse([{ ...product, priceList: { gbpMinor: 9.99 } }]).success,
    ).toBe(false);
    expect(
      productsFileSchema.safeParse([{ ...product, priceList: { eurMinor: -1 } }]).success,
    ).toBe(false);
  });

  it('normalises coupon codes to upper case', () => {
    const coupon = { code: ' spring15 ', expired: false, discountPercentage: 15, category: null };
    const parsed = customersFileSchema.parse([{ ...customer, discountCoupons: [coupon] }]);
    expect(parsed[0]?.discountCoupons[0]?.code).toBe('SPRING15');
  });
});
