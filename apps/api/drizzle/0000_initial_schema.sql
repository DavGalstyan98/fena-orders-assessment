CREATE TABLE "customer_coupons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" text NOT NULL,
	"code" text NOT NULL,
	"discount_bps" integer NOT NULL,
	"category" text,
	"expired" boolean NOT NULL,
	"status" text DEFAULT 'available' NOT NULL,
	"order_id" uuid,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_coupons_customer_code_key" UNIQUE("customer_id","code"),
	CONSTRAINT "customer_coupons_id_customer_key" UNIQUE("id","customer_id"),
	CONSTRAINT "customer_coupons_code_format" CHECK ("customer_coupons"."code" ~ '^[A-Z0-9_-]{1,32}$'),
	CONSTRAINT "customer_coupons_discount_range" CHECK ("customer_coupons"."discount_bps" BETWEEN 1 AND 10000),
	CONSTRAINT "customer_coupons_category_valid" CHECK ("customer_coupons"."category" IN ('furniture', 'electronics')),
	CONSTRAINT "customer_coupons_status_fields_consistent" CHECK (("customer_coupons"."status" = 'available' AND "customer_coupons"."order_id" IS NULL AND "customer_coupons"."consumed_at" IS NULL)
       OR ("customer_coupons"."status" = 'reserved' AND "customer_coupons"."order_id" IS NOT NULL AND "customer_coupons"."consumed_at" IS NULL)
       OR ("customer_coupons"."status" = 'consumed' AND "customer_coupons"."order_id" IS NOT NULL AND "customer_coupons"."consumed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"delivery_country" text NOT NULL,
	"order_currency" text NOT NULL,
	"completed_orders_count" integer DEFAULT 0 NOT NULL,
	"abandoned_orders_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_email_trimmed" CHECK ("customers"."email" = btrim("customers"."email") AND "customers"."email" <> ''),
	CONSTRAINT "customers_delivery_country_valid" CHECK ("customers"."delivery_country" IN ('GB', 'IE')),
	CONSTRAINT "customers_order_currency_valid" CHECK ("customers"."order_currency" IN ('GBP', 'EUR')),
	CONSTRAINT "customers_completed_orders_count_non_negative" CHECK ("customers"."completed_orders_count" >= 0),
	CONSTRAINT "customers_abandoned_orders_count_non_negative" CHECK ("customers"."abandoned_orders_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"scope" text NOT NULL,
	"key" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY("scope","key"),
	CONSTRAINT "idempotency_keys_hash_format" CHECK ("idempotency_keys"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "idempotency_keys_response_complete" CHECK (("idempotency_keys"."response_status" IS NULL) = ("idempotency_keys"."response_body" IS NULL)),
	CONSTRAINT "idempotency_keys_status_range" CHECK ("idempotency_keys"."response_status" BETWEEN 100 AND 599)
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_order_type_key" UNIQUE("order_id","type"),
	CONSTRAINT "notifications_type_valid" CHECK ("notifications"."type" IN ('order_confirmation', 'refund_confirmation')),
	CONSTRAINT "notifications_status_valid" CHECK ("notifications"."status" IN ('pending', 'retrying', 'sent', 'failed')),
	CONSTRAINT "notifications_attempts_non_negative" CHECK ("notifications"."attempts" >= 0),
	CONSTRAINT "notifications_sent_at_matches_status" CHECK (("notifications"."sent_at" IS NOT NULL) = ("notifications"."status" = 'sent'))
);
--> statement-breakpoint
CREATE TABLE "order_lines" (
	"order_id" uuid NOT NULL,
	"product_id" text NOT NULL,
	"product_name" text NOT NULL,
	"category" text,
	"unit_price_minor" integer NOT NULL,
	"quantity" integer NOT NULL,
	"backordered_quantity" integer DEFAULT 0 NOT NULL,
	"line_subtotal_minor" bigint NOT NULL,
	"line_discount_minor" bigint NOT NULL,
	"line_vat_minor" bigint NOT NULL,
	"line_total_minor" bigint NOT NULL,
	CONSTRAINT "order_lines_pkey" PRIMARY KEY("order_id","product_id"),
	CONSTRAINT "order_lines_category_valid" CHECK ("order_lines"."category" IN ('furniture', 'electronics')),
	CONSTRAINT "order_lines_unit_price_range" CHECK ("order_lines"."unit_price_minor" BETWEEN 0 AND 10000000),
	CONSTRAINT "order_lines_quantity_range" CHECK ("order_lines"."quantity" BETWEEN 1 AND 99),
	CONSTRAINT "order_lines_backordered_range" CHECK ("order_lines"."backordered_quantity" BETWEEN 0 AND "order_lines"."quantity"),
	CONSTRAINT "order_lines_amounts_valid" CHECK ("order_lines"."line_subtotal_minor" = "order_lines"."unit_price_minor"::bigint * "order_lines"."quantity"
       AND "order_lines"."line_discount_minor" BETWEEN 0 AND "order_lines"."line_subtotal_minor"
       AND "order_lines"."line_vat_minor" >= 0
       AND "order_lines"."line_total_minor" = "order_lines"."line_subtotal_minor" - "order_lines"."line_discount_minor" + "order_lines"."line_vat_minor")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" text NOT NULL,
	"customer_email" text NOT NULL,
	"customer_name" text NOT NULL,
	"delivery_country" text NOT NULL,
	"currency" text NOT NULL,
	"vat_rate_bps" integer NOT NULL,
	"coupon_id" uuid,
	"coupon_code" text,
	"coupon_discount_bps" integer,
	"subtotal_minor" bigint NOT NULL,
	"discount_minor" bigint NOT NULL,
	"vat_minor" bigint NOT NULL,
	"total_minor" bigint NOT NULL,
	"order_status" text NOT NULL,
	"payment_status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"stock_released_at" timestamp with time zone,
	"refunded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_id_customer_key" UNIQUE("id","customer_id"),
	CONSTRAINT "orders_delivery_country_valid" CHECK ("orders"."delivery_country" IN ('GB', 'IE')),
	CONSTRAINT "orders_currency_valid" CHECK ("orders"."currency" IN ('GBP', 'EUR')),
	CONSTRAINT "orders_vat_rate_range" CHECK ("orders"."vat_rate_bps" BETWEEN 0 AND 10000),
	CONSTRAINT "orders_coupon_snapshot_complete" CHECK (("orders"."coupon_id" IS NULL AND "orders"."coupon_code" IS NULL AND "orders"."coupon_discount_bps" IS NULL)
       OR ("orders"."coupon_id" IS NOT NULL AND "orders"."coupon_code" IS NOT NULL AND "orders"."coupon_discount_bps" BETWEEN 1 AND 10000)),
	CONSTRAINT "orders_amounts_valid" CHECK ("orders"."subtotal_minor" >= 0 AND "orders"."discount_minor" >= 0 AND "orders"."vat_minor" >= 0
       AND "orders"."discount_minor" <= "orders"."subtotal_minor"
       AND "orders"."total_minor" = "orders"."subtotal_minor" - "orders"."discount_minor" + "orders"."vat_minor"),
	CONSTRAINT "orders_discount_requires_coupon" CHECK ("orders"."coupon_id" IS NOT NULL OR "orders"."discount_minor" = 0),
	CONSTRAINT "orders_status_pair_valid" CHECK (("orders"."order_status", "orders"."payment_status") IN (
        ('awaiting_payment', 'pending'), ('awaiting_payment', 'failed'),
        ('confirmed', 'paid'), ('cancelled', 'expired'), ('refunded', 'refunded'))),
	CONSTRAINT "orders_expires_after_creation" CHECK ("orders"."expires_at" > "orders"."created_at"),
	CONSTRAINT "orders_paid_at_matches_status" CHECK (("orders"."paid_at" IS NOT NULL) = ("orders"."payment_status" IN ('paid', 'refunded'))),
	CONSTRAINT "orders_expiry_fields_match_status" CHECK (("orders"."expired_at" IS NOT NULL) = ("orders"."payment_status" = 'expired')
       AND ("orders"."stock_released_at" IS NOT NULL) = ("orders"."payment_status" = 'expired')),
	CONSTRAINT "orders_refunded_at_matches_status" CHECK (("orders"."refunded_at" IS NOT NULL) = ("orders"."payment_status" = 'refunded'))
);
--> statement-breakpoint
CREATE TABLE "payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"failure_reason" text,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_attempts_outcome_valid" CHECK ("payment_attempts"."outcome" IN ('succeeded', 'failed')),
	CONSTRAINT "payment_attempts_failure_reason_matches_outcome" CHECK (("payment_attempts"."outcome" = 'failed' AND "payment_attempts"."failure_reason" IS NOT NULL AND "payment_attempts"."failure_reason" IN ('card_declined', 'insufficient_funds'))
       OR ("payment_attempts"."outcome" = 'succeeded' AND "payment_attempts"."failure_reason" IS NULL)),
	CONSTRAINT "payment_attempts_amount_non_negative" CHECK ("payment_attempts"."amount_minor" >= 0),
	CONSTRAINT "payment_attempts_currency_valid" CHECK ("payment_attempts"."currency" IN ('GBP', 'EUR'))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_description" text NOT NULL,
	"category" text,
	"in_stock" integer NOT NULL,
	"allow_selling_when_out_of_stock" boolean NOT NULL,
	"price_gbp_minor" integer,
	"price_eur_minor" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_category_valid" CHECK ("products"."category" IN ('furniture', 'electronics')),
	CONSTRAINT "products_stock_non_negative_unless_backorder" CHECK ("products"."in_stock" >= 0 OR "products"."allow_selling_when_out_of_stock"),
	CONSTRAINT "products_price_gbp_range" CHECK ("products"."price_gbp_minor" BETWEEN 0 AND 10000000),
	CONSTRAINT "products_price_eur_range" CHECK ("products"."price_eur_minor" BETWEEN 0 AND 10000000)
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"failure_reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "refunds_status_valid" CHECK ("refunds"."status" IN ('requested', 'succeeded', 'failed')),
	CONSTRAINT "refunds_amount_non_negative" CHECK ("refunds"."amount_minor" >= 0),
	CONSTRAINT "refunds_attempts_non_negative" CHECK ("refunds"."attempts" >= 0),
	CONSTRAINT "refunds_fields_match_status" CHECK (("refunds"."completed_at" IS NULL) = ("refunds"."status" = 'requested')
       AND ("refunds"."failure_reason" IS NOT NULL) = ("refunds"."status" = 'failed'))
);
--> statement-breakpoint
CREATE TABLE "vat_rates" (
	"country" text PRIMARY KEY NOT NULL,
	"rate_bps" integer NOT NULL,
	CONSTRAINT "vat_rates_country_valid" CHECK ("vat_rates"."country" IN ('GB', 'IE')),
	CONSTRAINT "vat_rates_rate_range" CHECK ("vat_rates"."rate_bps" BETWEEN 0 AND 10000)
);
--> statement-breakpoint
ALTER TABLE "customer_coupons" ADD CONSTRAINT "customer_coupons_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_coupons" ADD CONSTRAINT "customer_coupons_order_belongs_to_customer_fk" FOREIGN KEY ("order_id","customer_id") REFERENCES "public"."orders"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_coupon_belongs_to_customer_fk" FOREIGN KEY ("coupon_id","customer_id") REFERENCES "public"."customer_coupons"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_email_lower_key" ON "customers" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "orders_customer_created_idx" ON "orders" USING btree ("customer_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_unpaid_expires_at_idx" ON "orders" USING btree ("expires_at") WHERE "orders"."payment_status" IN ('pending', 'failed');--> statement-breakpoint
CREATE INDEX "payment_attempts_order_idx" ON "payment_attempts" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_one_success_per_order" ON "payment_attempts" USING btree ("order_id") WHERE "payment_attempts"."outcome" = 'succeeded';--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_one_active_per_order" ON "refunds" USING btree ("order_id") WHERE "refunds"."status" IN ('requested', 'succeeded');