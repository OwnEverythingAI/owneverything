CREATE TABLE "project_task_views" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"filters" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_task_views_organization_id_user_id_id_pk" PRIMARY KEY("organization_id","user_id","id")
);
--> statement-breakpoint
CREATE INDEX "project_tasks_due_idx" ON "project_tasks" USING btree ("organization_id","due_date","id");--> statement-breakpoint
CREATE INDEX "project_tasks_assignee_due_idx" ON "project_tasks" USING btree ("organization_id","assignee_id","due_date","id");