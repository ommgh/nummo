ALTER TABLE "grants" ADD COLUMN "invoice_id" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "missing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "missing_checks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pull_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pull_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "onchain_missing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "onchain_missing_reads" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "checkout_sessions_customer_idx" ON "checkout_sessions" USING btree ("org_id","env","customer_id");--> statement-breakpoint
CREATE INDEX "outbox_scope_pending_idx" ON "outbox" USING btree ("org_id","env","next_attempt_at","id") WHERE delivered_at is null and dead_at is null;--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "settlement_attempts_invoice_idx" ON "settlement_attempts" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "settlement_attempts_subscription_idx" ON "settlement_attempts" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "settlement_attempts_checkout_idx" ON "settlement_attempts" USING btree ("checkout_session_id");