import { z } from 'zod';

export const CURRENCIES = ['GBP', 'EUR'] as const;
export const COUNTRIES = ['GB', 'IE'] as const;
export const CATEGORIES = ['furniture', 'electronics'] as const;

export const currencySchema = z.enum(CURRENCIES);
export const countrySchema = z.enum(COUNTRIES);
export const categorySchema = z.enum(CATEGORIES).nullable();

export type Currency = z.infer<typeof currencySchema>;
export type Country = z.infer<typeof countrySchema>;
export type Category = z.infer<typeof categorySchema>;

/**
 * Money on the wire: a non-negative integer number of minor units (pence / cent).
 * Serialised as a JSON number. Safe because every amount the system can produce is bounded
 * far below Number.MAX_SAFE_INTEGER (max order ≈ 50 lines × 99 × 10 000 000 × 1.23 ≈ 6.1e10);
 * the bound is still asserted so an out-of-range value fails loudly instead of losing precision.
 */
export const minorUnitsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
