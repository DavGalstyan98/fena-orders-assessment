CREATE TABLE "fake_provider_refunds" (
	"refund_id" uuid PRIMARY KEY NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fake_provider_refunds_amount_non_negative" CHECK ("fake_provider_refunds"."amount_minor" >= 0),
	CONSTRAINT "fake_provider_refunds_outcome_valid" CHECK ("fake_provider_refunds"."outcome" IN ('succeeded', 'declined')),
	CONSTRAINT "fake_provider_refunds_currency_valid" CHECK ("fake_provider_refunds"."currency" IN ('GBP', 'EUR'))
);
--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_failure_reason_valid" CHECK ("refunds"."failure_reason" IS NULL OR "refunds"."failure_reason" IN ('provider_declined', 'provider_unavailable'));