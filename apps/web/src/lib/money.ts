import type { Currency } from '@fena/contracts';

const LOCALES: Record<Currency, string> = { GBP: 'en-GB', EUR: 'en-IE' };
const formatters = new Map<Currency, Intl.NumberFormat>();

/** Display only: the server computes every amount. Both currencies have 2 minor digits. */
export function formatMoney(minor: number, currency: Currency): string {
  let formatter = formatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat(LOCALES[currency], { style: 'currency', currency });
    formatters.set(currency, formatter);
  }
  return formatter.format(minor / 100);
}

/** 2000 → "20%", 1250 → "12.5%". */
export function formatPercent(bps: number): string {
  return `${String(bps / 100)}%`;
}

export const COUNTRY_NAMES = { GB: 'United Kingdom', IE: 'Ireland' } as const;
