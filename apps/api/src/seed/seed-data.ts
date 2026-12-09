/**
 * Seed input in the exact shape of the provided data structures (PDF §6.1, §6.2).
 * Strict objects: if the real dataset differs in shape, seeding fails loudly instead of
 * silently dropping fields.
 */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

import { CATEGORIES, COUNTRIES, CURRENCIES, MAX_UNIT_PRICE_MINOR } from '../db/schema.js';

/** apps/api/seed, from both src/seed and dist/seed. */
const SEED_FOLDER = new URL('../../seed/', import.meta.url);

const category = z.enum(CATEGORIES).nullable();
const minorUnits = z.number().int().min(0).max(MAX_UNIT_PRICE_MINOR);

/** 12.5 % → 1250 bps. Rejects values that need more than two decimals or fall outside (0, 100]. */
export function percentageToBps(percentage: number): number {
  const bps = Math.round(percentage * 100);
  if (Math.abs(percentage * 100 - bps) > 1e-9 || bps < 1 || bps > 10_000) {
    throw new RangeError(`discount percentage ${percentage} must be in (0, 100] with ≤ 2 decimals`);
  }
  return bps;
}

const couponSchema = z.strictObject({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{1,32}$/, 'coupon code must be 1-32 letters, digits, - or _'),
  expired: z.boolean(),
  discountPercentage: z.number().transform((value, ctx) => {
    try {
      return percentageToBps(value);
    } catch (error: unknown) {
      ctx.addIssue({ code: 'custom', message: String(error) });
      return z.NEVER;
    }
  }),
  category,
});

const customerSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  email: z.string().trim().pipe(z.email()),
  deliveryCountry: z.enum(COUNTRIES),
  orderCurrency: z.enum(CURRENCIES),
  completedOrdersCount: z.number().int().min(0),
  abandonedOrdersCount: z.number().int().min(0),
  discountCoupons: z.array(couponSchema).superRefine((coupons, ctx) => {
    const seen = new Set<string>();
    for (const coupon of coupons) {
      if (seen.has(coupon.code)) {
        ctx.addIssue({ code: 'custom', message: `duplicate coupon code ${coupon.code}` });
      }
      seen.add(coupon.code);
    }
  }),
});

const productSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  shortDescription: z.string(),
  inStock: z.number().int(),
  allowSellingWhenOutOfStock: z.boolean(),
  category,
  priceList: z.strictObject({
    gbpMinor: minorUnits.optional(),
    eurMinor: minorUnits.optional(),
  }),
});

function uniqueBy<T>(
  items: readonly T[],
  key: (item: T) => string,
  label: string,
  ctx: z.RefinementCtx,
) {
  const seen = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) ctx.addIssue({ code: 'custom', message: `duplicate ${label} ${value}` });
    seen.add(value);
  }
}

export const customersFileSchema = z.array(customerSchema).superRefine((customers, ctx) => {
  uniqueBy(customers, (c) => c.id, 'customer id', ctx);
  uniqueBy(customers, (c) => c.email.toLowerCase(), 'customer email', ctx);
});

export const productsFileSchema = z
  .array(
    productSchema.refine((p) => p.inStock >= 0 || p.allowSellingWhenOutOfStock, {
      error: 'negative stock is only allowed for backorderable products',
    }),
  )
  .superRefine((products, ctx) => {
    uniqueBy(products, (p) => p.id, 'product id', ctx);
  });

export type SeedCustomer = z.infer<typeof customerSchema>;
export type SeedProduct = z.infer<typeof productSchema>;

export interface SeedData {
  readonly customers: readonly SeedCustomer[];
  readonly products: readonly SeedProduct[];
}

/** Standard VAT rates. Configuration data, snapshotted onto each order. */
export const VAT_RATES = [
  { country: 'GB', rateBps: 2000 },
  { country: 'IE', rateBps: 2300 },
] as const;

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(file, SEED_FOLDER), 'utf8'));
}

export async function loadSeedData(): Promise<SeedData> {
  return {
    customers: customersFileSchema.parse(await readJson('customers.json')),
    products: productsFileSchema.parse(await readJson('products.json')),
  };
}
