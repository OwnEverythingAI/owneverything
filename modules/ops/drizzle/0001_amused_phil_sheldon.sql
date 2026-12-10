CREATE TABLE "ops_alert_tasks" (
	"organization_id" text NOT NULL,
	"alert_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"linked_by" jsonb NOT NULL,
	"linked_at" text NOT NULL,
	CONSTRAINT "ops_alert_tasks_organization_id_alert_id_task_id_pk" PRIMARY KEY("organization_id","alert_id","task_id")
);
--> statement-breakpoint
ALTER TABLE "ops_alerts" ADD COLUMN "task_skipped" text;--> statement-breakpoint
ALTER TABLE "ops_alerts" ADD COLUMN "ticket_skipped" text;--> statement-breakpoint
ALTER TABLE "ops_sources" ADD COLUMN "auto_task" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ops_sources" ADD COLUMN "task_severity" text DEFAULT 'critical' NOT NULL;--> statement-breakpoint
ALTER TABLE "ops_sources" ADD COLUMN "task_project_id" uuid;--> statement-breakpoint
ALTER TABLE "ops_sources" ADD COLUMN "encrypted_secret" text;--> statement-breakpoint
ALTER TABLE "ops_sources" ADD COLUMN "secret_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ops_alert_tasks" ADD CONSTRAINT "ops_alert_tasks_organization_id_alert_id_ops_alerts_organization_id_id_fk" FOREIGN KEY ("organization_id","alert_id") REFERENCES "public"."ops_alerts"("organization_id","id") ON DELETE no action ON UPDATE no action;