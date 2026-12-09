import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrations.js';
import { customerCoupons, customers, products, vatRates } from '../../src/db/schema.js';
import { seedDatabase } from '../../src/seed/seed.js';
import { loadSeedData } from '../../src/seed/seed-data.js';
import { createEmptyDatabase, createMigratedDatabase } from '../helpers/test-database.js';

describe('migrations', () => {
  it('apply cleanly to an empty database and are idempotent', async () => {
    const url = await createEmptyDatabase();
    await runMigrations(url);
    await runMigrations(url);

    const database = createDatabase(url);
    try {
      const applied = await database.pool.query(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
      );
      const tables = await database.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
      );
      const bossSchema = await database.pool.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'pgboss' AND table_name = 'job'`,
      );
      expect(applied.rows).toEqual([{ n: 5 }]);
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'customer_coupons',
        'customers',
        'fake_provider_refunds',
        'idempotency_keys',
        'notifications',
        'order_lines',
        'orders',
        'payment_attempts',
        'products',
        'refunds',
        'vat_rates',
      ]);
      expect(bossSchema.rowCount).toBe(1);
    } finally {
      await database.close();
    }
  });
});

describe('seed', () => {
  it('loads the synthetic dataset with its edge cases', async () => {
    const database = createDatabase(await createMigratedDatabase());
    try {
      const inserted = await seedDatabase(database.db, await loadSeedData());
      expect(inserted).toEqual({ customers: 6, coupons: 9, products: 12, vatRates: 2 });

      const db = database.db;
      expect(await db.select().from(vatRates).orderBy(asc(vatRates.country))).toEqual([
        { country: 'GB', rateBps: 2000 },
        { country: 'IE', rateBps: 2300 },
      ]);

      const [dana] = await db
        .select({ id: customers.id, email: customers.email })
        .from(customers)
        .where(sql`lower(${customers.email}) = 'dana.smith@example.com'`);
      expect(dana).toEqual({ id: 'cus_006', email: 'Dana.Smith@Example.com' });

      const coupons = await db
        .select({
          customerId: customerCoupons.customerId,
          code: customerCoupons.code,
          discountBps: customerCoupons.discountBps,
          status: customerCoupons.status,
        })
        .from(customerCoupons)
        .where(sql`${customerCoupons.code} IN ('HALF12', 'WELCOME10', 'FREE100')`)
        .orderBy(asc(customerCoupons.customerId));
      expect(coupons).toEqual([
        { customerId: 'cus_001', code: 'WELCOME10', discountBps: 1000, status: 'available' },
        { customerId: 'cus_002', code: 'HALF12', discountBps: 1250, status: 'available' },
        { customerId: 'cus_003', code: 'WELCOME10', discountBps: 1000, status: 'available' },
        { customerId: 'cus_004', code: 'FREE100', discountBps: 10000, status: 'available' },
      ]);

      const edgeProducts = await db
        .select({
          id: products.id,
          inStock: products.inStock,
          backorder: products.allowSellingWhenOutOfStock,
          gbp: products.priceGbpMinor,
          eur: products.priceEurMinor,
        })
        .from(products)
        .where(sql`${products.id} IN ('prd_003', 'prd_006', 'prd_007', 'prd_012')`)
        .orderBy(asc(products.id));
      expect(edgeProducts).toEqual([
        { id: 'prd_003', inStock: 0, backorder: true, gbp: 39900, eur: 45900 },
        { id: 'prd_006', inStock: 8, backorder: false, gbp: 32999, eur: null },
        { id: 'prd_007', inStock: 50, backorder: false, gbp: null, eur: 2499 },
        { id: 'prd_012', inStock: 4, backorder: false, gbp: null, eur: null },
      ]);
    } finally {
      await database.close();
    }
  });

  it('is idempotent and never overwrites runtime state', async () => {
    const database = createDatabase(await createMigratedDatabase());
    try {
      const data = await loadSeedData();
      await seedDatabase(database.db, data);
      // Runtime changes after the first seed: stock reserved, counter incremented.
      await database.db.update(products).set({ inStock: 0 }).where(eq(products.id, 'prd_002'));
      await database.db
        .update(customers)
        .set({ completedOrdersCount: 4 })
        .where(eq(customers.id, 'cus_001'));

      expect(await seedDatabase(database.db, data)).toEqual({
        customers: 0,
        coupons: 0,
        products: 0,
        vatRates: 0,
      });

      const counts = await database.pool.query<{ c: number; k: number; p: number }>(
        `SELECT (SELECT count(*)::int FROM customers) AS c,
                (SELECT count(*)::int FROM customer_coupons) AS k,
                (SELECT count(*)::int FROM products) AS p`,
      );
      expect(counts.rows).toEqual([{ c: 6, k: 9, p: 12 }]);
      const [chair] = await database.db
        .select({ inStock: products.inStock })
        .from(products)
        .where(eq(products.id, 'prd_002'));
      const [alice] = await database.db
        .select({ completed: customers.completedOrdersCount })
        .from(customers)
        .where(eq(customers.id, 'cus_001'));
      expect(chair?.inStock).toBe(0);
      expect(alice?.completed).toBe(4);
    } finally {
      await database.close();
    }
  });
});
