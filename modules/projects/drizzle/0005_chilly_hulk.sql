CREATE TABLE "project_cycles" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"number" integer NOT NULL,
	"name" text NOT NULL,
	"start_date" text NOT NULL,
	"end_date" text NOT NULL,
	"status" text DEFAULT 'upcoming' NOT NULL,
	"auto_rollover" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_cycles_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_milestones" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"target_date" text,
	"status" text DEFAULT 'planned' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_milestones_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_task_comments" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"author" jsonb NOT NULL,
	"author_id" text NOT NULL,
	"author_name" text NOT NULL,
	"body" text NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_task_comments_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "cycle_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "milestone_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "triage_state" text;--> statement-breakpoint
ALTER TABLE "project_milestones" ADD CONSTRAINT "project_milestones_project_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_comments" ADD CONSTRAINT "project_task_comments_task_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_cycles_number_idx" ON "project_cycles" USING btree ("organization_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "project_cycles_active_idx" ON "project_cycles" USING btree ("organization_id") WHERE "project_cycles"."status" = 'active';--> statement-breakpoint
CREATE INDEX "project_cycles_status_idx" ON "project_cycles" USING btree ("organization_id","status","start_date");--> statement-breakpoint
CREATE UNIQUE INDEX "project_milestones_project_id_idx" ON "project_milestones" USING btree ("organization_id","project_id","id");--> statement-breakpoint
CREATE INDEX "project_milestones_project_pos_idx" ON "project_milestones" USING btree ("organization_id","project_id","position","id");--> statement-breakpoint
CREATE INDEX "project_task_comments_task_idx" ON "project_task_comments" USING btree ("organization_id","task_id","created_at","id");--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_cycle_fk" FOREIGN KEY ("organization_id","cycle_id") REFERENCES "public"."project_cycles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_milestone_fk" FOREIGN KEY ("organization_id","project_id","milestone_id") REFERENCES "public"."project_milestones"("organization_id","project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_tasks_cycle_idx" ON "project_tasks" USING btree ("organization_id","cycle_id","id");--> statement-breakpoint
CREATE INDEX "project_tasks_milestone_idx" ON "project_tasks" USING btree ("organization_id","milestone_id","id");--> statement-breakpoint
CREATE INDEX "project_tasks_triage_idx" ON "project_tasks" USING btree ("organization_id","triage_state","id");