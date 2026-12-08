CREATE TABLE "ops_alert_tickets" (
	"organization_id" text NOT NULL,
	"alert_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"linked_by" jsonb NOT NULL,
	"linked_at" text NOT NULL,
	CONSTRAINT "ops_alert_tickets_organization_id_alert_id_ticket_id_pk" PRIMARY KEY("organization_id","alert_id","ticket_id")
);
--> statement-breakpoint
CREATE TABLE "ops_alerts" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"name" text NOT NULL,
	"severity" text NOT NULL,
	"status" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"labels" jsonb NOT NULL,
	"service" text,
	"release" text,
	"environment" text,
	"url" text,
	"first_seen_at" text NOT NULL,
	"last_seen_at" text NOT NULL,
	"observed_at" text NOT NULL,
	"resolved_at" text,
	"delivery_count" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "ops_alerts_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "ops_sources" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_ticket" boolean DEFAULT false NOT NULL,
	"ticket_severity" text DEFAULT 'critical' NOT NULL,
	"created_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "ops_sources_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "ops_alert_tickets" ADD CONSTRAINT "ops_alert_tickets_organization_id_alert_id_ops_alerts_organization_id_id_fk" FOREIGN KEY ("organization_id","alert_id") REFERENCES "public"."ops_alerts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops_alerts" ADD CONSTRAINT "ops_alerts_organization_id_source_id_ops_sources_organization_id_id_fk" FOREIGN KEY ("organization_id","source_id") REFERENCES "public"."ops_sources"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ops_alert_fingerprint_idx" ON "ops_alerts" USING btree ("organization_id","source_id","fingerprint");--> statement-breakpoint
CREATE INDEX "ops_alert_recent_idx" ON "ops_alerts" USING btree ("organization_id","last_seen_at","id");--> statement-breakpoint
CREATE INDEX "ops_alert_status_idx" ON "ops_alerts" USING btree ("organization_id","status","severity");--> statement-breakpoint
CREATE UNIQUE INDEX "ops_source_key_idx" ON "ops_sources" USING btree ("organization_id","key");