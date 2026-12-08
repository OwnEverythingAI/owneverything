CREATE TABLE "workspace_notification_preferences" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"muted_sources" jsonb NOT NULL,
	"version" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_notification_preferences_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_notifications" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"recipient_id" text NOT NULL,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"dedup_key" text NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"record_module" text NOT NULL,
	"record_type" text NOT NULL,
	"record_id" text NOT NULL,
	"actor" jsonb NOT NULL,
	"created_at" timestamp (6) with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "workspace_notifications_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_notifications_dedup_idx" ON "workspace_notifications" USING btree ("organization_id","recipient_id","source","dedup_key");--> statement-breakpoint
CREATE INDEX "workspace_notifications_inbox_idx" ON "workspace_notifications" USING btree ("organization_id","recipient_id","created_at","id");--> statement-breakpoint
CREATE INDEX "workspace_notifications_unread_idx" ON "workspace_notifications" USING btree ("organization_id","recipient_id","created_at","id") WHERE acknowledged_at is null;--> statement-breakpoint
CREATE INDEX "workspace_notifications_record_idx" ON "workspace_notifications" USING btree ("organization_id","source","record_module","record_type","record_id");