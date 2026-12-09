import type { Database } from '../db/client.js';
import { customerCoupons, customers, products, vatRates } from '../db/schema.js';
import { VAT_RATES, type SeedData } from './seed-data.js';

export interface SeedResult {
  readonly customers: number;
  readonly coupons: number;
  readonly products: number;
  readonly vatRates: number;
}

/**
 * Inserts initial data in one transaction. Insert-only (`ON CONFLICT DO NOTHING`): re-running
 * is safe and never overwrites runtime state such as reserved stock, coupon reservations or
 * customer counters. To reload changed seed files, recreate the database.
 * Returns the number of rows actually inserted.
 */
export async function seedDatabase(db: Database, data: SeedData): Promise<SeedResult> {
  return db.transaction(async (tx) => {
    const insertedVat = await tx
      .insert(vatRates)
      .values([...VAT_RATES])
      .onConflictDoNothing()
      .returning({ country: vatRates.country });

    const insertedCustomers =
      data.customers.length === 0
        ? []
        : await tx
            .insert(customers)
            .values(
              data.customers.map((c) => ({
                id: c.id,
                name: c.name,
                email: c.email,
                deliveryCountry: c.deliveryCountry,
                orderCurrency: c.orderCurrency,
                completedOrdersCount: c.completedOrdersCount,
                abandonedOrdersCount: c.abandonedOrdersCount,
              })),
            )
            .onConflictDoNothing()
            .returning({ id: customers.id });

    const couponRows = data.customers.flatMap((c) =>
      c.discountCoupons.map((coupon) => ({
        customerId: c.id,
        code: coupon.code,
        discountBps: coupon.discountPercentage,
        category: coupon.category,
        expired: coupon.expired,
      })),
    );
    const insertedCoupons =
      couponRows.length === 0
        ? []
        : await tx
            .insert(customerCoupons)
            .values(couponRows)
            .onConflictDoNothing()
            .returning({ id: customerCoupons.id });

    const insertedProducts =
      data.products.length === 0
        ? []
        : await tx
            .insert(products)
            .values(
              data.products.map((p) => ({
                id: p.id,
                name: p.name,
                shortDescription: p.shortDescription,
                category: p.category,
                inStock: p.inStock,
                allowSellingWhenOutOfStock: p.allowSellingWhenOutOfStock,
                priceGbpMinor: p.priceList.gbpMinor ?? null,
                priceEurMinor: p.priceList.eurMinor ?? null,
              })),
            )
            .onConflictDoNothing()
            .returning({ id: products.id });

    return {
      customers: insertedCustomers.length,
      coupons: insertedCoupons.length,
      products: insertedProducts.length,
      vatRates: insertedVat.length,
    };
  });
}
