import { MAX_LINE_QUANTITY, type Availability, type Product } from '@fena/contracts';
import { asc } from 'drizzle-orm';

import type { Executor } from '../../db/client.js';
import { products } from '../../db/schema.js';

type ProductRow = typeof products.$inferSelect;

export function availabilityOf(
  row: Pick<ProductRow, 'inStock' | 'allowSellingWhenOutOfStock'>,
): Availability {
  if (row.inStock > 0) return 'in_stock';
  return row.allowSellingWhenOutOfStock ? 'backorder' : 'out_of_stock';
}

export function maxOrderQuantity(
  row: Pick<ProductRow, 'inStock' | 'allowSellingWhenOutOfStock'>,
): number {
  if (row.allowSellingWhenOutOfStock) return MAX_LINE_QUANTITY;
  return Math.min(MAX_LINE_QUANTITY, Math.max(0, row.inStock));
}

export async function listProducts(db: Executor): Promise<Product[]> {
  const rows = await db.select().from(products).orderBy(asc(products.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    shortDescription: row.shortDescription,
    category: row.category,
    prices: { GBP: row.priceGbpMinor, EUR: row.priceEurMinor },
    availability: availabilityOf(row),
    maxOrderQuantity: maxOrderQuantity(row),
  }));
}
