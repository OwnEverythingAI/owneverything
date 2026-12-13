CREATE TABLE "capture_attributions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"email_normalized" text NOT NULL,
	"crm_contact_id" uuid,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"referrer" text,
	"landing_path" text,
	"is_first_touch" boolean DEFAULT false NOT NULL,
	"is_last_touch" boolean DEFAULT false NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "capture_attributions_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "capture_forms" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"fields_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"double_opt_in_required" boolean DEFAULT true NOT NULL,
	"confirmation_from" text,
	"confirmation_subject" text,
	"confirmation_body_text" text,
	"target_crm_list_id" uuid,
	"create_deal" boolean DEFAULT false NOT NULL,
	"default_deal_stage_key" text,
	"default_deal_value_minor" integer,
	"default_deal_currency" text,
	"create_project_task" boolean DEFAULT false NOT NULL,
	"target_project_id" uuid,
	"redirect_url" text,
	"success_message" text,
	"turnstile_enabled" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "capture_forms_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "capture_rate_limits" (
	"organization_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "capture_rate_limits_pk" PRIMARY KEY("organization_id","scope_key","window_start")
);
--> statement-breakpoint
CREATE TABLE "capture_submissions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"form_slug" text NOT NULL,
	"email_normalized" text NOT NULL,
	"display_name" text,
	"company_name" text,
	"company_domain" text,
	"raw_payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ingest_snapshot" jsonb NOT NULL,
	"untrusted_text" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"crm_sync_status" text DEFAULT 'not_ready' NOT NULL,
	"crm_contact_id" uuid,
	"crm_company_id" uuid,
	"crm_deal_id" uuid,
	"crm_list_entry_id" uuid,
	"project_task_id" uuid,
	"crm_error" text,
	"ip_hash" text,
	"user_agent" text,
	"idempotency_hash" text,
	"received_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"ingested_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "capture_submissions_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "capture_verification_tokens" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"form_id" uuid NOT NULL,
	"email_normalized" text NOT NULL,
	"token_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"dispatch_status" text DEFAULT 'pending' NOT NULL,
	"dispatch_error" text,
	"provider_message_id" text,
	"claimed_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "capture_verification_tokens_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "capture_attributions" ADD CONSTRAINT "capture_attributions_submission_fk" FOREIGN KEY ("organization_id","submission_id") REFERENCES "public"."capture_submissions"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capture_submissions" ADD CONSTRAINT "capture_submissions_form_fk" FOREIGN KEY ("organization_id","form_id") REFERENCES "public"."capture_forms"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "capture_verification_tokens" ADD CONSTRAINT "capture_verification_tokens_submission_fk" FOREIGN KEY ("organization_id","submission_id") REFERENCES "public"."capture_submissions"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_attributions_submission_uidx" ON "capture_attributions" USING btree ("organization_id","submission_id");--> statement-breakpoint
CREATE INDEX "capture_attributions_email_occurred_idx" ON "capture_attributions" USING btree ("organization_id","email_normalized","occurred_at");--> statement-breakpoint
CREATE INDEX "capture_attributions_contact_idx" ON "capture_attributions" USING btree ("organization_id","crm_contact_id");--> statement-breakpoint
CREATE INDEX "capture_attributions_first_touch_idx" ON "capture_attributions" USING btree ("organization_id","email_normalized") WHERE is_first_touch = true;--> statement-breakpoint
CREATE INDEX "capture_attributions_last_touch_idx" ON "capture_attributions" USING btree ("organization_id","email_normalized") WHERE is_last_touch = true;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_forms_slug_uidx" ON "capture_forms" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE INDEX "capture_rate_limits_expires_idx" ON "capture_rate_limits" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "capture_submissions_form_received_idx" ON "capture_submissions" USING btree ("organization_id","form_id","received_at");--> statement-breakpoint
CREATE INDEX "capture_submissions_email_received_idx" ON "capture_submissions" USING btree ("organization_id","email_normalized","received_at");--> statement-breakpoint
CREATE INDEX "capture_submissions_crm_sync_idx" ON "capture_submissions" USING btree ("organization_id","crm_sync_status");--> statement-breakpoint
CREATE UNIQUE INDEX "capture_submissions_idempotency_uidx" ON "capture_submissions" USING btree ("organization_id","form_id","idempotency_hash") WHERE idempotency_hash is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "capture_verification_tokens_hash_uidx" ON "capture_verification_tokens" USING btree ("organization_id","token_hash");--> statement-breakpoint
CREATE INDEX "capture_verification_tokens_dispatch_created_idx" ON "capture_verification_tokens" USING btree ("organization_id","dispatch_status","created_at");--> statement-breakpoint
CREATE INDEX "capture_verification_tokens_dispatch_lease_idx" ON "capture_verification_tokens" USING btree ("organization_id","dispatch_status","lease_expires_at");