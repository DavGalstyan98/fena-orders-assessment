import { z } from 'zod';

import { categorySchema, minorUnitsSchema } from './money.js';

export const MAX_LINE_QUANTITY = 99;
export const MAX_ORDER_LINES = 50;

export const availabilitySchema = z.enum(['in_stock', 'backorder', 'out_of_stock']);
export type Availability = z.infer<typeof availabilitySchema>;

export const productSchema = z.object({
  id: z.string(),
  name: z.string(),
  shortDescription: z.string(),
  category: categorySchema,
  /** VAT-exclusive unit prices; null = not sold in that currency. */
  prices: z.object({ GBP: minorUnitsSchema.nullable(), EUR: minorUnitsSchema.nullable() }),
  availability: availabilitySchema,
  /** Upper bound for the quantity selector (0 when the product cannot be ordered). */
  maxOrderQuantity: z.number().int().min(0).max(MAX_LINE_QUANTITY),
});

export const productListSchema = z.object({ products: z.array(productSchema) });

export type Product = z.infer<typeof productSchema>;
export type ProductList = z.infer<typeof productListSchema>;
