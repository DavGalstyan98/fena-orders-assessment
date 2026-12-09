/**
 * Quote = the authoritative price of a prospective order, computed server-side.
 *
 * Split in two so order creation can reuse it to revalidate inside its transaction:
 *  - loadQuoteContext(executor, request): reads customer, products, VAT rate and coupon.
 *    Read-only; never mutates stock, coupons or customers.
 *  - buildQuote(context, request): pure; applies availability, coupon eligibility and pricing.
 */
import type {
  Category,
  Country,
  Currency,
  ParsedQuoteRequest,
  QuoteLine,
  QuoteResponse,
  UnavailableReason,
} from '@fena/contracts';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import type { Executor } from '../../db/client.js';
import { customerCoupons, customers, products, vatRates } from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';
import { priceOrder, type PricingCoupon } from '../pricing/pricing.js';

export interface QuoteContext {
  readonly customer: {
    readonly id: string;
    readonly name: string;
    readonly email: string;
    readonly deliveryCountry: Country;
    readonly currency: Currency;
  };
  readonly vatRateBps: number;
  readonly products: ReadonlyMap<string, typeof products.$inferSelect>;
  readonly coupon: typeof customerCoupons.$inferSelect | null;
}

export interface LoadOptions {
  /**
   * Lock the coupon and product rows (FOR NO KEY UPDATE) so the values read cannot change before
   * the caller's transaction ends. Used by order creation; quotes read without locks.
   * Lock order (all writers follow it, see orders/create-order.ts): coupon, then products by id.
   */
  readonly lock: boolean;
}

export async function loadQuoteContext(
  db: Executor,
  request: ParsedQuoteRequest,
  { lock }: LoadOptions = { lock: false },
): Promise<QuoteContext> {
  // Email is already trimmed and lower-cased by the request schema; stored emails keep their case.
  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(sql`lower(${customers.email})`, request.email));
  if (!customer) {
    throw new DomainError(422, 'CUSTOMER_NOT_FOUND', 'No customer account exists for this email');
  }

  const [vat] = await db
    .select()
    .from(vatRates)
    .where(eq(vatRates.country, customer.deliveryCountry));
  if (!vat) {
    throw new DomainError(
      422,
      'UNSUPPORTED_DELIVERY_COUNTRY',
      `Orders cannot be delivered to ${customer.deliveryCountry}`,
    );
  }

  let coupon: QuoteContext['coupon'] = null;
  if (request.couponCode !== undefined) {
    const couponQuery = db
      .select()
      .from(customerCoupons)
      .where(
        and(
          eq(customerCoupons.customerId, customer.id),
          eq(customerCoupons.code, request.couponCode),
        ),
      );
    const [row] = lock ? await couponQuery.for('no key update') : await couponQuery;
    // Another customer's code is indistinguishable from a non-existent one (no leakage).
    if (!row) throw new DomainError(422, 'COUPON_NOT_FOUND', 'This coupon code is not valid');
    coupon = row;
  }

  const productIds = request.items.map((item) => item.productId);
  // Sorted by id so concurrent orders lock shared products in the same order (no deadlocks).
  const productQuery = db
    .select()
    .from(products)
    .where(inArray(products.id, productIds))
    .orderBy(asc(products.id));
  const productRows = lock ? await productQuery.for('no key update') : await productQuery;
  const productMap = new Map(productRows.map((row) => [row.id, row]));
  const unknown = productIds.filter((id) => !productMap.has(id));
  if (unknown.length > 0) {
    throw new DomainError(422, 'PRODUCT_NOT_FOUND', 'Some products do not exist', {
      productIds: unknown,
    });
  }

  return {
    customer: {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      deliveryCountry: customer.deliveryCountry,
      currency: customer.orderCurrency,
    },
    vatRateBps: vat.rateBps,
    products: productMap,
    coupon,
  };
}

function assertCouponUsable(
  coupon: NonNullable<QuoteContext['coupon']>,
  requestedCategories: readonly Category[],
): PricingCoupon {
  if (coupon.expired) {
    throw new DomainError(422, 'COUPON_EXPIRED', 'This coupon has expired');
  }
  if (coupon.status === 'consumed') {
    throw new DomainError(422, 'COUPON_ALREADY_USED', 'This coupon has already been used');
  }
  if (coupon.status === 'reserved') {
    throw new DomainError(
      409,
      'COUPON_IN_USE',
      'This coupon is held by another unpaid order. Pay or wait for that order to expire.',
      { orderId: coupon.orderId },
    );
  }
  // Eligibility is judged on what the customer asked for, not on what is currently available,
  // so a temporarily unavailable item does not turn into a misleading coupon error.
  const applies =
    coupon.category === null ||
    requestedCategories.some((category) => category === coupon.category);
  if (!applies) {
    throw new DomainError(
      422,
      'COUPON_NOT_APPLICABLE',
      `This coupon only applies to ${coupon.category ?? 'eligible'} products`,
      { category: coupon.category },
    );
  }
  return { discountBps: coupon.discountBps, category: coupon.category };
}

function unavailableReason(
  product: typeof products.$inferSelect,
  unitPrice: number | null,
  quantity: number,
): UnavailableReason | null {
  if (unitPrice === null) return { code: 'NOT_PRICED_IN_CURRENCY' };
  if (!product.allowSellingWhenOutOfStock && product.inStock < quantity) {
    return { code: 'INSUFFICIENT_STOCK', available: Math.max(0, product.inStock) };
  }
  return null;
}

export function buildQuote(context: QuoteContext, request: ParsedQuoteRequest): QuoteResponse {
  const { currency } = context.customer;
  const requested = request.items.map((item) => {
    const product = context.products.get(item.productId);
    if (!product) throw new Error(`product ${item.productId} missing from context`);
    const unitPrice = currency === 'GBP' ? product.priceGbpMinor : product.priceEurMinor;
    return {
      item,
      product,
      unitPrice,
      reason: unavailableReason(product, unitPrice, item.quantity),
    };
  });

  const coupon = context.coupon
    ? assertCouponUsable(
        context.coupon,
        requested.map((r) => r.product.category),
      )
    : null;

  const purchasable = requested.flatMap((r) =>
    r.reason === null && r.unitPrice !== null
      ? [
          {
            productId: r.product.id,
            category: r.product.category,
            unitPriceMinor: r.unitPrice,
            quantity: r.item.quantity,
          },
        ]
      : [],
  );
  const priced = priceOrder(purchasable, context.vatRateBps, coupon);
  const pricedById = new Map(priced.lines.map((line) => [line.productId, line]));

  const lines = requested.map(({ item, product, unitPrice, reason }): QuoteLine => {
    const pricedLine = pricedById.get(product.id);
    return {
      productId: product.id,
      name: product.name,
      category: product.category,
      quantity: item.quantity,
      unitPriceMinor: reason?.code === 'NOT_PRICED_IN_CURRENCY' ? null : unitPrice,
      backorderedQuantity: product.allowSellingWhenOutOfStock
        ? item.quantity - Math.min(Math.max(product.inStock, 0), item.quantity)
        : 0,
      discountEligible: pricedLine?.discountEligible ?? false,
      amounts: pricedLine
        ? {
            subtotalMinor: pricedLine.subtotalMinor,
            discountMinor: pricedLine.discountMinor,
            vatMinor: pricedLine.vatMinor,
            totalMinor: pricedLine.totalMinor,
          }
        : null,
      unavailableReason: reason,
    };
  });

  const quote = {
    currency,
    deliveryCountry: context.customer.deliveryCountry,
    vatRateBps: context.vatRateBps,
    coupon: context.coupon
      ? {
          code: context.coupon.code,
          discountBps: context.coupon.discountBps,
          category: context.coupon.category,
        }
      : null,
    lines,
  };
  // Totals exist only for a fully purchasable order (see quoteResponseSchema).
  return lines.every((line) => line.unavailableReason === null)
    ? { ...quote, canPlaceOrder: true, totals: priced.totals }
    : { ...quote, canPlaceOrder: false, totals: null };
}
