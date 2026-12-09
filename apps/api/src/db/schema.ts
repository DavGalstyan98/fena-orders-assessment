/**
 * Database schema. Invariants that must hold under concurrency or
 * application bugs are enforced here, as the last line of defence:
 *  - enumerations and value ranges: CHECK constraints (text + CHECK, not pg enums,
 *    so adding a value is a one-line migration);
 *  - money: integer minor units; unit prices `integer`, aggregates `bigint` (50 lines ×
 *    99 × max unit price exceeds 2^31); line and order arithmetic checked per row;
 *    order totals = sum of lines checked by a deferred constraint trigger (migration 0001);
 *  - ownership: composite foreign keys keep coupons and orders on the same customer;
 *  - lifecycle: valid (order_status, payment_status) pairs and the timestamps each state requires.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  type PgTableExtraConfigValue,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const COUNTRIES = ['GB', 'IE'] as const;
export const CURRENCIES = ['GBP', 'EUR'] as const;
export const CATEGORIES = ['furniture', 'electronics'] as const;
export const COUPON_STATUSES = ['available', 'reserved', 'consumed'] as const;
export const ORDER_STATUSES = ['awaiting_payment', 'confirmed', 'cancelled', 'refunded'] as const;
export const PAYMENT_STATUSES = ['pending', 'failed', 'paid', 'expired', 'refunded'] as const;
export const PAYMENT_OUTCOMES = ['succeeded', 'failed'] as const;
export const PAYMENT_FAILURE_REASONS = ['card_declined', 'insufficient_funds'] as const;
export const REFUND_STATUSES = ['requested', 'succeeded', 'failed'] as const;
export const REFUND_FAILURE_REASONS = ['provider_declined', 'provider_unavailable'] as const;
export const NOTIFICATION_TYPES = ['order_confirmation', 'refund_confirmation'] as const;
export const NOTIFICATION_STATUSES = ['pending', 'retrying', 'sent', 'failed'] as const;

/** Upper bound for a unit price in minor units (100 000.00). Keeps line totals far from overflow. */
export const MAX_UNIT_PRICE_MINOR = 10_000_000;
export const MAX_LINE_QUANTITY = 99;

const inList = (values: readonly string[]) =>
  sql.raw(`(${values.map((value) => `'${value}'`).join(', ')})`);

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

const money = (name: string) => bigint(name, { mode: 'number' }).notNull();

export const customers = pgTable(
  'customers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    deliveryCountry: text('delivery_country', { enum: COUNTRIES }).notNull(),
    orderCurrency: text('order_currency', { enum: CURRENCIES }).notNull(),
    completedOrdersCount: integer('completed_orders_count').notNull().default(0),
    abandonedOrdersCount: integer('abandoned_orders_count').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('customers_email_lower_key').on(sql`lower(${t.email})`),
    check('customers_email_trimmed', sql`${t.email} = btrim(${t.email}) AND ${t.email} <> ''`),
    check('customers_delivery_country_valid', sql`${t.deliveryCountry} IN ${inList(COUNTRIES)}`),
    check('customers_order_currency_valid', sql`${t.orderCurrency} IN ${inList(CURRENCIES)}`),
    check('customers_completed_orders_count_non_negative', sql`${t.completedOrdersCount} >= 0`),
    check('customers_abandoned_orders_count_non_negative', sql`${t.abandonedOrdersCount} >= 0`),
  ],
);

export const products = pgTable(
  'products',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    shortDescription: text('short_description').notNull(),
    category: text('category', { enum: CATEGORIES }),
    inStock: integer('in_stock').notNull(),
    allowSellingWhenOutOfStock: boolean('allow_selling_when_out_of_stock').notNull(),
    priceGbpMinor: integer('price_gbp_minor'),
    priceEurMinor: integer('price_eur_minor'),
    ...timestamps,
  },
  (t) => [
    check('products_category_valid', sql`${t.category} IN ${inList(CATEGORIES)}`),
    // Negative stock = units owed to customers; only allowed for backorderable products.
    check(
      'products_stock_non_negative_unless_backorder',
      sql`${t.inStock} >= 0 OR ${t.allowSellingWhenOutOfStock}`,
    ),
    check(
      'products_price_gbp_range',
      sql`${t.priceGbpMinor} BETWEEN 0 AND ${sql.raw(String(MAX_UNIT_PRICE_MINOR))}`,
    ),
    check(
      'products_price_eur_range',
      sql`${t.priceEurMinor} BETWEEN 0 AND ${sql.raw(String(MAX_UNIT_PRICE_MINOR))}`,
    ),
  ],
);

export const vatRates = pgTable(
  'vat_rates',
  {
    country: text('country', { enum: COUNTRIES }).primaryKey(),
    rateBps: integer('rate_bps').notNull(),
  },
  (t) => [
    check('vat_rates_country_valid', sql`${t.country} IN ${inList(COUNTRIES)}`),
    check('vat_rates_rate_range', sql`${t.rateBps} BETWEEN 0 AND 10000`),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    customerEmail: text('customer_email').notNull(),
    customerName: text('customer_name').notNull(),
    deliveryCountry: text('delivery_country', { enum: COUNTRIES }).notNull(),
    currency: text('currency', { enum: CURRENCIES }).notNull(),
    vatRateBps: integer('vat_rate_bps').notNull(),
    couponId: uuid('coupon_id'),
    couponCode: text('coupon_code'),
    couponDiscountBps: integer('coupon_discount_bps'),
    subtotalMinor: money('subtotal_minor'),
    discountMinor: money('discount_minor'),
    vatMinor: money('vat_minor'),
    totalMinor: money('total_minor'),
    orderStatus: text('order_status', { enum: ORDER_STATUSES }).notNull(),
    paymentStatus: text('payment_status', { enum: PAYMENT_STATUSES }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    stockReleasedAt: timestamp('stock_released_at', { withTimezone: true }),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    ...timestamps,
  },
  (t): PgTableExtraConfigValue[] => [
    // Target for composite FKs that pin related rows to the same customer.
    unique('orders_id_customer_key').on(t.id, t.customerId),
    foreignKey({
      name: 'orders_coupon_belongs_to_customer_fk',
      columns: [t.couponId, t.customerId],
      foreignColumns: [customerCoupons.id, customerCoupons.customerId],
    }),
    index('orders_customer_created_idx').on(t.customerId, t.createdAt.desc()),
    // Sweeper scan: only unpaid orders, ordered by deadline.
    index('orders_unpaid_expires_at_idx')
      .on(t.expiresAt)
      .where(sql`${t.paymentStatus} IN ('pending', 'failed')`),
    check('orders_delivery_country_valid', sql`${t.deliveryCountry} IN ${inList(COUNTRIES)}`),
    check('orders_currency_valid', sql`${t.currency} IN ${inList(CURRENCIES)}`),
    check('orders_vat_rate_range', sql`${t.vatRateBps} BETWEEN 0 AND 10000`),
    check(
      'orders_coupon_snapshot_complete',
      sql`(${t.couponId} IS NULL AND ${t.couponCode} IS NULL AND ${t.couponDiscountBps} IS NULL)
       OR (${t.couponId} IS NOT NULL AND ${t.couponCode} IS NOT NULL AND ${t.couponDiscountBps} BETWEEN 1 AND 10000)`,
    ),
    check(
      'orders_amounts_valid',
      sql`${t.subtotalMinor} >= 0 AND ${t.discountMinor} >= 0 AND ${t.vatMinor} >= 0
       AND ${t.discountMinor} <= ${t.subtotalMinor}
       AND ${t.totalMinor} = ${t.subtotalMinor} - ${t.discountMinor} + ${t.vatMinor}`,
    ),
    // A discount can only come from a coupon.
    check(
      'orders_discount_requires_coupon',
      sql`${t.couponId} IS NOT NULL OR ${t.discountMinor} = 0`,
    ),
    check(
      'orders_status_pair_valid',
      sql`(${t.orderStatus}, ${t.paymentStatus}) IN (
        ('awaiting_payment', 'pending'), ('awaiting_payment', 'failed'),
        ('confirmed', 'paid'), ('cancelled', 'expired'), ('refunded', 'refunded'))`,
    ),
    check('orders_expires_after_creation', sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      'orders_paid_at_matches_status',
      sql`(${t.paidAt} IS NOT NULL) = (${t.paymentStatus} IN ('paid', 'refunded'))`,
    ),
    check(
      'orders_expiry_fields_match_status',
      sql`(${t.expiredAt} IS NOT NULL) = (${t.paymentStatus} = 'expired')
       AND (${t.stockReleasedAt} IS NOT NULL) = (${t.paymentStatus} = 'expired')`,
    ),
    check(
      'orders_refunded_at_matches_status',
      sql`(${t.refundedAt} IS NOT NULL) = (${t.paymentStatus} = 'refunded')`,
    ),
  ],
);

export const customerCoupons = pgTable(
  'customer_coupons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    code: text('code').notNull(),
    discountBps: integer('discount_bps').notNull(),
    category: text('category', { enum: CATEGORIES }),
    expired: boolean('expired').notNull(),
    status: text('status', { enum: COUPON_STATUSES }).notNull().default('available'),
    /** The order holding (reserved) or having used (consumed) the coupon. */
    orderId: uuid('order_id'),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    ...timestamps,
  },
  (t): PgTableExtraConfigValue[] => [
    unique('customer_coupons_customer_code_key').on(t.customerId, t.code),
    unique('customer_coupons_id_customer_key').on(t.id, t.customerId),
    foreignKey({
      name: 'customer_coupons_order_belongs_to_customer_fk',
      columns: [t.orderId, t.customerId],
      foreignColumns: [orders.id, orders.customerId],
    }),
    // Codes are stored normalised (trimmed, upper-case) so equality is case-insensitive.
    check('customer_coupons_code_format', sql`${t.code} ~ '^[A-Z0-9_-]{1,32}$'`),
    check('customer_coupons_discount_range', sql`${t.discountBps} BETWEEN 1 AND 10000`),
    check('customer_coupons_category_valid', sql`${t.category} IN ${inList(CATEGORIES)}`),
    check(
      'customer_coupons_status_fields_consistent',
      sql`(${t.status} = 'available' AND ${t.orderId} IS NULL AND ${t.consumedAt} IS NULL)
       OR (${t.status} = 'reserved' AND ${t.orderId} IS NOT NULL AND ${t.consumedAt} IS NULL)
       OR (${t.status} = 'consumed' AND ${t.orderId} IS NOT NULL AND ${t.consumedAt} IS NOT NULL)`,
    ),
  ],
);

export const orderLines = pgTable(
  'order_lines',
  {
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    productName: text('product_name').notNull(),
    category: text('category', { enum: CATEGORIES }),
    unitPriceMinor: integer('unit_price_minor').notNull(),
    quantity: integer('quantity').notNull(),
    backorderedQuantity: integer('backordered_quantity').notNull().default(0),
    lineSubtotalMinor: money('line_subtotal_minor'),
    lineDiscountMinor: money('line_discount_minor'),
    lineVatMinor: money('line_vat_minor'),
    lineTotalMinor: money('line_total_minor'),
  },
  (t) => [
    // One line per product per order (duplicate product ids are rejected).
    primaryKey({ name: 'order_lines_pkey', columns: [t.orderId, t.productId] }),
    check('order_lines_category_valid', sql`${t.category} IN ${inList(CATEGORIES)}`),
    check(
      'order_lines_unit_price_range',
      sql`${t.unitPriceMinor} BETWEEN 0 AND ${sql.raw(String(MAX_UNIT_PRICE_MINOR))}`,
    ),
    check(
      'order_lines_quantity_range',
      sql`${t.quantity} BETWEEN 1 AND ${sql.raw(String(MAX_LINE_QUANTITY))}`,
    ),
    check(
      'order_lines_backordered_range',
      sql`${t.backorderedQuantity} BETWEEN 0 AND ${t.quantity}`,
    ),
    check(
      'order_lines_amounts_valid',
      sql`${t.lineSubtotalMinor} = ${t.unitPriceMinor}::bigint * ${t.quantity}
       AND ${t.lineDiscountMinor} BETWEEN 0 AND ${t.lineSubtotalMinor}
       AND ${t.lineVatMinor} >= 0
       AND ${t.lineTotalMinor} = ${t.lineSubtotalMinor} - ${t.lineDiscountMinor} + ${t.lineVatMinor}`,
    ),
  ],
);

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    outcome: text('outcome', { enum: PAYMENT_OUTCOMES }).notNull(),
    failureReason: text('failure_reason', { enum: PAYMENT_FAILURE_REASONS }),
    amountMinor: money('amount_minor'),
    currency: text('currency', { enum: CURRENCIES }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('payment_attempts_order_idx').on(t.orderId, t.createdAt),
    // An order can be paid at most once, whatever races happen upstream.
    uniqueIndex('payment_attempts_one_success_per_order')
      .on(t.orderId)
      .where(sql`${t.outcome} = 'succeeded'`),
    check('payment_attempts_outcome_valid', sql`${t.outcome} IN ${inList(PAYMENT_OUTCOMES)}`),
    check(
      'payment_attempts_failure_reason_matches_outcome',
      // IS NOT NULL is required: `NULL IN (…)` is NULL, and a NULL CHECK result passes.
      sql`(${t.outcome} = 'failed' AND ${t.failureReason} IS NOT NULL AND ${t.failureReason} IN ${inList(PAYMENT_FAILURE_REASONS)})
       OR (${t.outcome} = 'succeeded' AND ${t.failureReason} IS NULL)`,
    ),
    check('payment_attempts_amount_non_negative', sql`${t.amountMinor} >= 0`),
    check('payment_attempts_currency_valid', sql`${t.currency} IN ${inList(CURRENCIES)}`),
  ],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    amountMinor: money('amount_minor'),
    status: text('status', { enum: REFUND_STATUSES }).notNull().default('requested'),
    failureReason: text('failure_reason', { enum: REFUND_FAILURE_REASONS }),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    // At most one refund in flight or done per order; a failed one may be retried.
    uniqueIndex('refunds_one_active_per_order')
      .on(t.orderId)
      .where(sql`${t.status} IN ('requested', 'succeeded')`),
    check('refunds_status_valid', sql`${t.status} IN ${inList(REFUND_STATUSES)}`),
    check(
      'refunds_failure_reason_valid',
      sql`${t.failureReason} IS NULL OR ${t.failureReason} IN ${inList(REFUND_FAILURE_REASONS)}`,
    ),
    check('refunds_amount_non_negative', sql`${t.amountMinor} >= 0`),
    check('refunds_attempts_non_negative', sql`${t.attempts} >= 0`),
    check(
      'refunds_fields_match_status',
      sql`(${t.completedAt} IS NULL) = (${t.status} = 'requested')
       AND (${t.failureReason} IS NOT NULL) = (${t.status} = 'failed')`,
    ),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    type: text('type', { enum: NOTIFICATION_TYPES }).notNull(),
    status: text('status', { enum: NOTIFICATION_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique('notifications_order_type_key').on(t.orderId, t.type),
    check('notifications_type_valid', sql`${t.type} IN ${inList(NOTIFICATION_TYPES)}`),
    check('notifications_status_valid', sql`${t.status} IN ${inList(NOTIFICATION_STATUSES)}`),
    check('notifications_attempts_non_negative', sql`${t.attempts} >= 0`),
    check(
      'notifications_sent_at_matches_status',
      sql`(${t.sentAt} IS NOT NULL) = (${t.status} = 'sent')`,
    ),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: uuid('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'idempotency_keys_pkey', columns: [t.scope, t.key] }),
    index('idempotency_keys_created_at_idx').on(t.createdAt),
    check('idempotency_keys_hash_format', sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'idempotency_keys_response_complete',
      sql`(${t.responseStatus} IS NULL) = (${t.responseBody} IS NULL)`,
    ),
    check('idempotency_keys_status_range', sql`${t.responseStatus} BETWEEN 100 AND 599`),
  ],
);

/**
 * The simulated refund provider's own records (an external system in production). Keyed by our
 * refund id, which is the idempotency key sent to the provider: a repeated call returns the
 * recorded result instead of moving money again.
 */
export const fakeProviderRefunds = pgTable(
  'fake_provider_refunds',
  {
    refundId: uuid('refund_id').primaryKey(),
    amountMinor: money('amount_minor'),
    currency: text('currency', { enum: CURRENCIES }).notNull(),
    outcome: text('outcome', { enum: ['succeeded', 'declined', 'cancelled'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('fake_provider_refunds_amount_non_negative', sql`${t.amountMinor} >= 0`),
    check(
      'fake_provider_refunds_outcome_valid',
      sql`${t.outcome} IN ('succeeded', 'declined', 'cancelled')`,
    ),
    check('fake_provider_refunds_currency_valid', sql`${t.currency} IN ${inList(CURRENCIES)}`),
  ],
);
