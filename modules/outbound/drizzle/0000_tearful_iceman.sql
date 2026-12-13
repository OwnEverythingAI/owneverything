CREATE TABLE "outbound_deliveries" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"sequence_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"step_order" integer NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"email_sender_id" uuid NOT NULL,
	"dispatch_id" uuid,
	"idempotency_key" text NOT NULL,
	"batch_id" uuid,
	"approval_id" uuid,
	"approval_content_version" integer,
	"approval_fingerprint" text,
	"approved_by" text,
	"from_address" text NOT NULL,
	"recipient_normalized" text NOT NULL,
	"rendered_subject" text NOT NULL,
	"rendered_body" text NOT NULL,
	"status" text DEFAULT 'pending_approval' NOT NULL,
	"block_reason" text,
	"error_code" text,
	"provider_message_id" text,
	"internet_message_id" text,
	"provider_thread_id" text,
	"feedback_kind" text,
	"feedback_event_id" text,
	"feedback_recorded_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_deliveries_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "outbound_domain_health" (
	"organization_id" text NOT NULL,
	"domain_normalized" text NOT NULL,
	"daily_cap" integer DEFAULT 10 NOT NULL,
	"ramp_stage" integer DEFAULT 1 NOT NULL,
	"sent_count_total" integer DEFAULT 0 NOT NULL,
	"bounced_count_total" integer DEFAULT 0 NOT NULL,
	"complained_count_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_sent_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_bounced_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_complained_total" integer DEFAULT 0 NOT NULL,
	"circuit_breaker_paused" boolean DEFAULT false NOT NULL,
	"circuit_breaker_reason" text,
	"paused_at" timestamp with time zone,
	"cb_reset_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_domain_health_pk" PRIMARY KEY("organization_id","domain_normalized")
);
--> statement-breakpoint
CREATE TABLE "outbound_domain_quotas" (
	"organization_id" text NOT NULL,
	"domain_normalized" text NOT NULL,
	"window_date" text NOT NULL,
	"claimed_count" integer DEFAULT 0 NOT NULL,
	"sent_count" integer DEFAULT 0 NOT NULL,
	"daily_cap_snapshot" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_domain_quotas_pk" PRIMARY KEY("organization_id","domain_normalized","window_date")
);
--> statement-breakpoint
CREATE TABLE "outbound_enrollments" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"sequence_id" uuid NOT NULL,
	"crm_contact_id" uuid NOT NULL,
	"crm_company_id" uuid,
	"recipient_email" text NOT NULL,
	"recipient_normalized" text NOT NULL,
	"recipient_domain" text NOT NULL,
	"assigned_mailbox_id" uuid,
	"variables_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"current_step_order" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending_approval' NOT NULL,
	"halt_reason" text,
	"halted_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"next_send_at" timestamp with time zone,
	"last_approval_id" uuid,
	"last_thread_id" text,
	"last_internet_message_id" text,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_enrollments_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "outbound_mailboxes" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"email_sender_id" uuid NOT NULL,
	"inbox_mailbox_id" uuid,
	"label" text NOT NULL,
	"provider_kind" text NOT NULL,
	"from_address" text NOT NULL,
	"domain_normalized" text NOT NULL,
	"provider_inbox_id" text,
	"api_key_encrypted" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"min_spacing_seconds" integer DEFAULT 180 NOT NULL,
	"last_sent_at" timestamp with time zone,
	"next_eligible_send_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_mailboxes_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "outbound_reply_events" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"inbox_message_id" uuid NOT NULL,
	"enrollment_id" uuid,
	"match_kind" text NOT NULL,
	"from_address" text,
	"from_domain" text,
	"classification" text DEFAULT 'unknown' NOT NULL,
	"proposed_approval_id" uuid,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_reply_events_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "outbound_sequence_steps" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"sequence_id" uuid NOT NULL,
	"step_order" integer NOT NULL,
	"delay_days" integer DEFAULT 0 NOT NULL,
	"delay_hours" integer DEFAULT 0 NOT NULL,
	"subject_template" text NOT NULL,
	"body_template" text NOT NULL,
	"reply_in_thread" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_sequence_steps_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "outbound_sequences" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"sender_mailbox_ids" uuid[] NOT NULL,
	"target_crm_list_id" uuid,
	"approval_mode" text DEFAULT 'full_batch' NOT NULL,
	"template_approved_by" text,
	"template_approved_at" timestamp with time zone,
	"template_approval_id" uuid,
	"template_version" integer DEFAULT 1 NOT NULL,
	"stop_on_reply" boolean DEFAULT true NOT NULL,
	"stop_on_domain_reply" boolean DEFAULT false NOT NULL,
	"min_jitter_seconds" integer DEFAULT 30 NOT NULL,
	"max_jitter_seconds" integer DEFAULT 240 NOT NULL,
	"send_window_start_hour" integer DEFAULT 8 NOT NULL,
	"send_window_end_hour" integer DEFAULT 18 NOT NULL,
	"send_window_tz" text DEFAULT 'UTC' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_sequences_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "outbound_deliveries" ADD CONSTRAINT "outbound_deliveries_enrollment_fk" FOREIGN KEY ("organization_id","enrollment_id") REFERENCES "public"."outbound_enrollments"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_enrollments" ADD CONSTRAINT "outbound_enrollments_sequence_fk" FOREIGN KEY ("organization_id","sequence_id") REFERENCES "public"."outbound_sequences"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbound_sequence_steps" ADD CONSTRAINT "outbound_sequence_steps_sequence_fk" FOREIGN KEY ("organization_id","sequence_id") REFERENCES "public"."outbound_sequences"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_deliveries_step_uidx" ON "outbound_deliveries" USING btree ("organization_id","enrollment_id","step_order");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_deliveries_feedback_event_uidx" ON "outbound_deliveries" USING btree ("organization_id","feedback_event_id") WHERE feedback_event_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_deliveries_status_enrollment_idx" ON "outbound_deliveries" USING btree ("organization_id","status","enrollment_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_internet_msg_idx" ON "outbound_deliveries" USING btree ("organization_id","internet_message_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_provider_msg_idx" ON "outbound_deliveries" USING btree ("organization_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_dispatch_idx" ON "outbound_deliveries" USING btree ("organization_id","dispatch_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_provider_thread_idx" ON "outbound_deliveries" USING btree ("organization_id","provider_thread_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_approval_idx" ON "outbound_deliveries" USING btree ("organization_id","approval_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_mailbox_sent_idx" ON "outbound_deliveries" USING btree ("organization_id","mailbox_id","sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_enrollments_active_contact_uidx" ON "outbound_enrollments" USING btree ("organization_id","sequence_id","crm_contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_enrollments_active_addr_uidx" ON "outbound_enrollments" USING btree ("organization_id","sequence_id","recipient_normalized") WHERE status IN ('pending_approval', 'active', 'paused');--> statement-breakpoint
CREATE INDEX "outbound_enrollments_due_idx" ON "outbound_enrollments" USING btree ("organization_id","status","next_send_at");--> statement-breakpoint
CREATE INDEX "outbound_enrollments_reply_addr_idx" ON "outbound_enrollments" USING btree ("organization_id","recipient_normalized","status");--> statement-breakpoint
CREATE INDEX "outbound_enrollments_reply_domain_idx" ON "outbound_enrollments" USING btree ("organization_id","recipient_domain","status");--> statement-breakpoint
CREATE INDEX "outbound_enrollments_lease_idx" ON "outbound_enrollments" USING btree ("organization_id","status","lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_mailboxes_sender_uidx" ON "outbound_mailboxes" USING btree ("organization_id","email_sender_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_mailboxes_from_uidx" ON "outbound_mailboxes" USING btree ("organization_id","from_address");--> statement-breakpoint
CREATE INDEX "outbound_mailboxes_domain_idx" ON "outbound_mailboxes" USING btree ("organization_id","domain_normalized");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_reply_events_msg_uidx" ON "outbound_reply_events" USING btree ("organization_id","inbox_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outbound_sequence_steps_order_uidx" ON "outbound_sequence_steps" USING btree ("organization_id","sequence_id","step_order");--> statement-breakpoint
CREATE INDEX "outbound_sequences_status_idx" ON "outbound_sequences" USING btree ("organization_id","status");