CREATE TABLE "broadcast_audiences" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"topic_key" text DEFAULT '*' NOT NULL,
	"crm_list_id" uuid,
	"crm_filter_json" jsonb,
	"geo_filter_json" jsonb,
	"tag_filter_json" jsonb,
	"capture_form_slugs" text[] DEFAULT '{}' NOT NULL,
	"require_double_opt_in" boolean DEFAULT true NOT NULL,
	"estimated_count" integer DEFAULT 0 NOT NULL,
	"last_evaluated_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_audiences_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "broadcast_consent_records" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"email_normalized" text NOT NULL,
	"topic_key" text DEFAULT '*' NOT NULL,
	"status" text DEFAULT 'confirmed' NOT NULL,
	"proof_kind" text NOT NULL,
	"consent_source" text NOT NULL,
	"source_module" text,
	"source_record_id" text,
	"verification_token_hash" text,
	"ip_hash" text,
	"user_agent" text,
	"confirmed_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_consent_records_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "broadcast_senders" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"email_sender_id" uuid NOT NULL,
	"sender_key" text NOT NULL,
	"label" text NOT NULL,
	"provider_kind" text NOT NULL,
	"from_address" text NOT NULL,
	"reply_to" text,
	"domain_normalized" text NOT NULL,
	"dkim_selectors" text[] DEFAULT '{}' NOT NULL,
	"api_key_encrypted" text,
	"webhook_secret_encrypted" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending_dns' NOT NULL,
	"dns_checked_at" timestamp with time zone,
	"dns_status_json" jsonb,
	"daily_cap" integer DEFAULT 200 NOT NULL,
	"sent_count_total" integer DEFAULT 0 NOT NULL,
	"bounced_count_total" integer DEFAULT 0 NOT NULL,
	"complained_count_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_sent_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_bounced_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_complained_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_at" timestamp with time zone,
	"circuit_breaker_paused" boolean DEFAULT false NOT NULL,
	"circuit_breaker_reason" text,
	"paused_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_senders_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "broadcast_webhook_events" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"provider" text NOT NULL,
	"source_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"payload_hash" text NOT NULL,
	"recipient_emails" text[] DEFAULT '{}' NOT NULL,
	"provider_message_id" text,
	"outcome" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_webhook_events_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" DROP CONSTRAINT "broadcast_campaigns_status_chk";--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "broadcast_sender_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "email_sender_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "audience_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "topic_key" text DEFAULT '*' NOT NULL;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "preview_text" text;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "body_html" text;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "audience_snapshot_json" jsonb;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "frozen_audience_json" jsonb;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "complained_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "consent_record_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "variables_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "dispatch_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "internet_message_id" text;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "feedback_kind" text;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "feedback_event_id" text;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD COLUMN "feedback_recorded_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_audiences_slug_uidx" ON "broadcast_audiences" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_consent_active_uidx" ON "broadcast_consent_records" USING btree ("organization_id","email_normalized","topic_key") WHERE status = 'confirmed';--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_consent_source_uidx" ON "broadcast_consent_records" USING btree ("organization_id","source_module","source_record_id","topic_key") WHERE source_record_id is not null;--> statement-breakpoint
CREATE INDEX "broadcast_consent_email_idx" ON "broadcast_consent_records" USING btree ("organization_id","email_normalized","status");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_senders_email_sender_uidx" ON "broadcast_senders" USING btree ("organization_id","email_sender_id");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_senders_key_uidx" ON "broadcast_senders" USING btree ("organization_id","sender_key");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_senders_from_uidx" ON "broadcast_senders" USING btree ("organization_id","from_address");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_webhook_events_source_uidx" ON "broadcast_webhook_events" USING btree ("organization_id","provider","source_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_webhook_events_hash_uidx" ON "broadcast_webhook_events" USING btree ("organization_id","payload_hash");--> statement-breakpoint
CREATE INDEX "broadcast_campaigns_sender_status_idx" ON "broadcast_campaigns" USING btree ("organization_id","broadcast_sender_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_deliveries_feedback_event_uidx" ON "broadcast_deliveries" USING btree ("organization_id","feedback_event_id") WHERE feedback_event_id is not null;--> statement-breakpoint
CREATE INDEX "broadcast_deliveries_provider_msg_idx" ON "broadcast_deliveries" USING btree ("organization_id","provider_message_id");--> statement-breakpoint
CREATE INDEX "broadcast_deliveries_campaign_sent_idx" ON "broadcast_deliveries" USING btree ("organization_id","campaign_id","sent_at");--> statement-breakpoint
CREATE INDEX "broadcast_deliveries_email_sent_idx" ON "broadcast_deliveries" USING btree ("organization_id","email","sent_at");--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD CONSTRAINT "broadcast_campaigns_complained_count_chk" CHECK ("broadcast_campaigns"."complained_count" >= 0);--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD CONSTRAINT "broadcast_campaigns_status_chk" CHECK ("broadcast_campaigns"."status" in ('draft', 'scheduled', 'sending', 'paused', 'paused_circuit_breaker', 'sent', 'cancelled'));--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD CONSTRAINT "broadcast_deliveries_feedback_kind_chk" CHECK ("broadcast_deliveries"."feedback_kind" is null or "broadcast_deliveries"."feedback_kind" in ('hard_bounce', 'complaint'));