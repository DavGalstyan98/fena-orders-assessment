/**
 * Authoritative price calculation (docs/DECISIONS.md, Money). Pure, integer-only, no I/O.
 *
 * Per line, in this order:
 *   subtotal = unit price × quantity
 *   discount = eligible ? round(subtotal × discountBps / 10 000) : 0
 *   vat      = round((subtotal − discount) × vatRateBps / 10 000)
 *   total    = subtotal − discount + vat
 * Rounding is half-up on non-negative integers. Order totals are sums of line values, so the
 * lines always add up exactly to the totals (also enforced by the DB totals trigger).
 */
import type { Category } from '@fena/contracts';

export const BPS_DENOMINATOR = 10_000;

export interface Amounts {
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly vatMinor: number;
  readonly totalMinor: number;
}

export interface PricingLineInput {
  readonly productId: string;
  readonly category: Category;
  readonly unitPriceMinor: number;
  readonly quantity: number;
}

export interface PricingCoupon {
  readonly discountBps: number;
  /** null = applies to every line. */
  readonly category: Category;
}

export interface PricedLine extends Amounts {
  readonly productId: string;
  readonly discountEligible: boolean;
}

export interface PricedOrder {
  readonly lines: readonly PricedLine[];
  readonly totals: Amounts;
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${value}`);
  }
}

/** round(numerator / denominator), halves rounded up. Integer-only: no floating-point step. */
export function roundHalfUpDiv(numerator: number, denominator: number): number {
  assertNonNegativeSafeInteger(numerator, 'numerator');
  if (!Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new RangeError(`denominator must be a positive safe integer, got ${denominator}`);
  }
  // floor((2n + d) / (2d)); integer division via Math.floor is exact while 2n + d is a safe integer.
  const doubled = 2 * numerator + denominator;
  assertNonNegativeSafeInteger(doubled, 'intermediate value');
  return Math.floor(doubled / (2 * denominator));
}

/** applyBps(amount, bps) = round(amount × bps / 10 000), guarding the multiplication. */
function applyBps(amountMinor: number, bps: number): number {
  const product = amountMinor * bps;
  assertNonNegativeSafeInteger(product, 'amount × basis points');
  return roundHalfUpDiv(product, BPS_DENOMINATOR);
}

export function isCouponEligible(coupon: PricingCoupon, category: Category): boolean {
  return coupon.category === null || coupon.category === category;
}

export function priceOrder(
  lines: readonly PricingLineInput[],
  vatRateBps: number,
  coupon: PricingCoupon | null,
): PricedOrder {
  if (!Number.isInteger(vatRateBps) || vatRateBps < 0 || vatRateBps > BPS_DENOMINATOR) {
    throw new RangeError(`VAT rate must be 0..${BPS_DENOMINATOR} bps, got ${vatRateBps}`);
  }
  if (
    coupon &&
    (!Number.isInteger(coupon.discountBps) ||
      coupon.discountBps < 1 ||
      coupon.discountBps > BPS_DENOMINATOR)
  ) {
    throw new RangeError(
      `coupon discount must be 1..${BPS_DENOMINATOR} bps, got ${coupon.discountBps}`,
    );
  }

  const priced = lines.map((line): PricedLine => {
    assertNonNegativeSafeInteger(line.unitPriceMinor, 'unit price');
    if (!Number.isInteger(line.quantity) || line.quantity < 1) {
      throw new RangeError(`quantity must be a positive integer, got ${line.quantity}`);
    }
    const subtotalMinor = line.unitPriceMinor * line.quantity;
    assertNonNegativeSafeInteger(subtotalMinor, 'line subtotal');
    const discountEligible = coupon !== null && isCouponEligible(coupon, line.category);
    const discountMinor =
      coupon && discountEligible ? applyBps(subtotalMinor, coupon.discountBps) : 0;
    const vatMinor = applyBps(subtotalMinor - discountMinor, vatRateBps);
    return {
      productId: line.productId,
      discountEligible,
      subtotalMinor,
      discountMinor,
      vatMinor,
      totalMinor: subtotalMinor - discountMinor + vatMinor,
    };
  });

  const sum = (pick: (line: PricedLine) => number) => {
    const total = priced.reduce((acc, line) => acc + pick(line), 0);
    assertNonNegativeSafeInteger(total, 'order total');
    return total;
  };

  return {
    lines: priced,
    totals: {
      subtotalMinor: sum((l) => l.subtotalMinor),
      discountMinor: sum((l) => l.discountMinor),
      vatMinor: sum((l) => l.vatMinor),
      totalMinor: sum((l) => l.totalMinor),
    },
  };
}
