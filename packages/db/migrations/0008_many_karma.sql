CREATE TABLE "payment_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"env" "env" NOT NULL,
	"credential_hash" text NOT NULL,
	"protocol" text NOT NULL,
	"kind" text NOT NULL,
	"customer_id" text,
	"feature_id" text NOT NULL,
	"quantity" numeric(38, 9) NOT NULL,
	"amount" bigint NOT NULL,
	"pay_to" text NOT NULL,
	"details" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"signature" text,
	"wallet" text,
	"error" text,
	"lease_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "spend_key_locks" (
	"org_id" text NOT NULL,
	"env" "env" NOT NULL,
	"lock_id" text NOT NULL,
	"key_id" text NOT NULL,
	"held" numeric(38, 9) NOT NULL,
	CONSTRAINT "spend_key_locks_org_id_env_lock_id_pk" PRIMARY KEY("org_id","env","lock_id")
);
--> statement-breakpoint
CREATE TABLE "spend_key_usage" (
	"key_id" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"used" numeric(38, 9) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_key_usage_key_id_window_start_pk" PRIMARY KEY("key_id","window_start")
);
--> statement-breakpoint
CREATE TABLE "spend_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"env" "env" NOT NULL,
	"customer_id" text NOT NULL,
	"key_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"name" text,
	"features" jsonb,
	"max_per_request" numeric(38, 9),
	"budget_amount" numeric(38, 9),
	"budget_window" text,
	"allow_overage" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "spend_key_locks" ADD CONSTRAINT "spend_key_locks_key_id_spend_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."spend_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_key_usage" ADD CONSTRAINT "spend_key_usage_key_id_spend_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."spend_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_intents_credential_uq" ON "payment_intents" USING btree ("credential_hash");--> statement-breakpoint
CREATE INDEX "payment_intents_open_idx" ON "payment_intents" USING btree ("org_id","env","created_at") WHERE status in ('pending', 'settled');--> statement-breakpoint
CREATE INDEX "spend_key_locks_key_idx" ON "spend_key_locks" USING btree ("key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "spend_keys_hash_uq" ON "spend_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "spend_keys_customer_idx" ON "spend_keys" USING btree ("org_id","env","customer_id");--> statement-breakpoint
CREATE INDEX "payments_scope_time_idx" ON "payments" USING btree ("org_id","env","created_at");--> statement-breakpoint
CREATE INDEX "usage_events_scope_time_idx" ON "usage_events" USING btree ("org_id","env","occurred_at");