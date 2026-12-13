CREATE TABLE "broadcast_campaigns" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"subject" text NOT NULL,
	"body_markdown" text NOT NULL,
	"body_text" text,
	"from_name" text,
	"from_email" text,
	"reply_to_email" text,
	"audience_filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"scheduled_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"paused_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"recipient_count" integer DEFAULT 0 NOT NULL,
	"queued_count" integer DEFAULT 0 NOT NULL,
	"sent_count" integer DEFAULT 0 NOT NULL,
	"suppressed_count" integer DEFAULT 0 NOT NULL,
	"bounced_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"rejected_count" integer DEFAULT 0 NOT NULL,
	"blocked_count" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by_actor_kind" text,
	"created_by_actor_id" text,
	"sent_by_actor_kind" text,
	"sent_by_actor_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "broadcast_campaigns_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "broadcast_campaigns_status_chk" CHECK ("broadcast_campaigns"."status" in ('draft', 'scheduled', 'sending', 'paused', 'sent', 'cancelled')),
	CONSTRAINT "broadcast_campaigns_recipient_count_chk" CHECK ("broadcast_campaigns"."recipient_count" >= 0),
	CONSTRAINT "broadcast_campaigns_queued_count_chk" CHECK ("broadcast_campaigns"."queued_count" >= 0),
	CONSTRAINT "broadcast_campaigns_sent_count_chk" CHECK ("broadcast_campaigns"."sent_count" >= 0),
	CONSTRAINT "broadcast_campaigns_suppressed_count_chk" CHECK ("broadcast_campaigns"."suppressed_count" >= 0),
	CONSTRAINT "broadcast_campaigns_bounced_count_chk" CHECK ("broadcast_campaigns"."bounced_count" >= 0),
	CONSTRAINT "broadcast_campaigns_failed_count_chk" CHECK ("broadcast_campaigns"."failed_count" >= 0),
	CONSTRAINT "broadcast_campaigns_rejected_count_chk" CHECK ("broadcast_campaigns"."rejected_count" >= 0),
	CONSTRAINT "broadcast_campaigns_blocked_count_chk" CHECK ("broadcast_campaigns"."blocked_count" >= 0),
	CONSTRAINT "broadcast_campaigns_version_chk" CHECK ("broadcast_campaigns"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "broadcast_deliveries" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"contact_id" uuid,
	"email" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempted_by_actor_kind" text,
	"attempted_by_actor_id" text,
	"lease_expires_at" timestamp with time zone,
	"lease_token" uuid,
	"provider_message_id" text,
	"error_code" text,
	"error_message" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "broadcast_deliveries_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "broadcast_deliveries_status_chk" CHECK ("broadcast_deliveries"."status" in ('queued', 'sending', 'sent', 'suppressed', 'bounced', 'failed', 'rejected', 'blocked')),
	CONSTRAINT "broadcast_deliveries_attempts_chk" CHECK ("broadcast_deliveries"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "broadcast_suppressions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"email" text NOT NULL,
	"reason" text NOT NULL,
	"source" text,
	"campaign_id" uuid,
	"created_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "broadcast_suppressions_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "broadcast_suppressions_reason_chk" CHECK ("broadcast_suppressions"."reason" in ('unsubscribe', 'hard_bounce', 'complaint', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD CONSTRAINT "broadcast_deliveries_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."broadcast_campaigns"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broadcast_deliveries" ADD CONSTRAINT "broadcast_deliveries_contact_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE SET NULL ("contact_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broadcast_suppressions" ADD CONSTRAINT "broadcast_suppressions_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."broadcast_campaigns"("organization_id","id") ON DELETE SET NULL ("campaign_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "broadcast_campaigns_status_scheduled_idx" ON "broadcast_campaigns" USING btree ("organization_id","status","scheduled_at");--> statement-breakpoint
CREATE INDEX "broadcast_campaigns_updated_idx" ON "broadcast_campaigns" USING btree ("organization_id","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_deliveries_campaign_email_uidx" ON "broadcast_deliveries" USING btree ("organization_id","campaign_id","email");--> statement-breakpoint
CREATE INDEX "broadcast_deliveries_active_idx" ON "broadcast_deliveries" USING btree ("organization_id","status","next_attempt_at","lease_expires_at") WHERE "broadcast_deliveries"."status" in ('queued', 'sending');--> statement-breakpoint
CREATE INDEX "broadcast_deliveries_campaign_created_idx" ON "broadcast_deliveries" USING btree ("organization_id","campaign_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "broadcast_suppressions_org_email_uidx" ON "broadcast_suppressions" USING btree ("organization_id","email");--> statement-breakpoint
CREATE INDEX "broadcast_suppressions_updated_idx" ON "broadcast_suppressions" USING btree ("organization_id","updated_at","id");