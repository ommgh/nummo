ALTER TYPE "public"."invoice_kind" ADD VALUE 'charge';--> statement-breakpoint
ALTER TYPE "public"."invoice_line_kind" ADD VALUE 'charge';--> statement-breakpoint
ALTER TYPE "public"."invoice_line_kind" ADD VALUE 'discount';--> statement-breakpoint
ALTER TYPE "public"."invoice_line_kind" ADD VALUE 'trial';--> statement-breakpoint
CREATE TABLE "discount_redemptions" (
	"subscription_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"env" "env" NOT NULL,
	"code" text NOT NULL,
	"terms" jsonb NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD COLUMN "trial_hours" integer;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD COLUMN "discount" jsonb;--> statement-breakpoint
ALTER TABLE "env_settings" ADD COLUMN "discounts" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "trial_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "trial_converted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "trial_ending_sent_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "discount_redemptions_code_idx" ON "discount_redemptions" USING btree ("org_id","env","code");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_idempotency_uq" ON "invoices" USING btree ("org_id","env","idempotency_key") WHERE idempotency_key is not null;