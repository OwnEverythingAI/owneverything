CREATE TABLE "project_labels" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT 'gray' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_labels_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_keys" (
	"organization_id" text NOT NULL,
	"key" text NOT NULL,
	"project_id" uuid NOT NULL,
	CONSTRAINT "project_keys_organization_id_key_pk" PRIMARY KEY("organization_id","key")
);
--> statement-breakpoint
CREATE TABLE "project_task_activity" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"actor" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changes" jsonb NOT NULL,
	CONSTRAINT "project_task_activity_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_task_blocks" (
	"organization_id" text NOT NULL,
	"blocked_id" uuid NOT NULL,
	"blocker_id" uuid NOT NULL,
	CONSTRAINT "project_task_blocks_organization_id_blocked_id_blocker_id_pk" PRIMARY KEY("organization_id","blocked_id","blocker_id")
);
--> statement-breakpoint
CREATE TABLE "project_task_labels" (
	"organization_id" text NOT NULL,
	"task_id" uuid NOT NULL,
	"label_id" uuid NOT NULL,
	CONSTRAINT "project_task_labels_organization_id_task_id_label_id_pk" PRIMARY KEY("organization_id","task_id","label_id")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "key_editable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "next_task_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "done_categories" text[] DEFAULT '{completed,cancelled}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "status_category" text DEFAULT 'unstarted' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "priority" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "estimate" integer;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD COLUMN "references" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- ADR 0046 backfill: derive a unique key per workspace from each project name,
-- number existing tasks in a stable order, and categorize the four legacy statuses.
DO $$
DECLARE
  project record;
  base text;
  candidate text;
  suffix integer;
BEGIN
  FOR project IN SELECT organization_id, id, name FROM projects ORDER BY organization_id, id LOOP
    SELECT upper(string_agg(left(word, 1), '' ORDER BY position)) INTO base
      FROM regexp_split_to_table(trim(regexp_replace(project.name, '[^A-Za-z0-9]+', ' ', 'g')), '\s+') WITH ORDINALITY AS words(word, position)
      WHERE word <> '';
    IF base IS NULL OR length(base) < 2 THEN
      base := upper(left(regexp_replace(project.name, '[^A-Za-z0-9]', '', 'g'), 3));
    END IF;
    base := left(regexp_replace(coalesce(base, ''), '^[0-9]+', ''), 6);
    IF length(base) < 2 THEN
      base := 'PRJ';
    END IF;
    candidate := base;
    suffix := 2;
    WHILE EXISTS (SELECT 1 FROM project_keys WHERE organization_id = project.organization_id AND key = candidate) LOOP
      candidate := base || suffix::text;
      suffix := suffix + 1;
    END LOOP;
    INSERT INTO project_keys (organization_id, key, project_id) VALUES (project.organization_id, candidate, project.id);
    UPDATE projects SET key = candidate WHERE organization_id = project.organization_id AND id = project.id;
  END LOOP;
END $$;--> statement-breakpoint
UPDATE "project_tasks" AS t SET "number" = ranked.n FROM (
  SELECT organization_id, id, row_number() OVER (PARTITION BY organization_id, project_id ORDER BY due_date NULLS LAST, title, id) AS n FROM project_tasks
) AS ranked WHERE t.organization_id = ranked.organization_id AND t.id = ranked.id;--> statement-breakpoint
UPDATE "projects" AS p SET "next_task_number" = coalesce((SELECT max(t.number) FROM project_tasks t WHERE t.organization_id = p.organization_id AND t.project_id = p.id), 0) + 1;--> statement-breakpoint
UPDATE "project_tasks" SET "status_category" = CASE "status" WHEN 'done' THEN 'completed' WHEN 'in_progress' THEN 'started' WHEN 'in_review' THEN 'started' ELSE 'unstarted' END;--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "project_tasks" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "project_keys" ADD CONSTRAINT "project_keys_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_activity" ADD CONSTRAINT "project_task_activity_organization_id_task_id_project_tasks_organization_id_id_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_blocks" ADD CONSTRAINT "project_task_blocks_organization_id_blocked_id_project_tasks_organization_id_id_fk" FOREIGN KEY ("organization_id","blocked_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_blocks" ADD CONSTRAINT "project_task_blocks_organization_id_blocker_id_project_tasks_organization_id_id_fk" FOREIGN KEY ("organization_id","blocker_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_labels" ADD CONSTRAINT "project_task_labels_organization_id_task_id_project_tasks_organization_id_id_fk" FOREIGN KEY ("organization_id","task_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_task_labels" ADD CONSTRAINT "project_task_labels_organization_id_label_id_project_labels_organization_id_id_fk" FOREIGN KEY ("organization_id","label_id") REFERENCES "public"."project_labels"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_labels_name_idx" ON "project_labels" USING btree ("organization_id",lower("name"));--> statement-breakpoint
CREATE INDEX "project_task_activity_task_idx" ON "project_task_activity" USING btree ("organization_id","task_id","version");--> statement-breakpoint
CREATE INDEX "project_task_blocks_blocker_idx" ON "project_task_blocks" USING btree ("organization_id","blocker_id","blocked_id");--> statement-breakpoint
CREATE INDEX "project_task_labels_label_idx" ON "project_task_labels" USING btree ("organization_id","label_id","task_id");--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_organization_id_parent_id_project_tasks_organization_id_id_fk" FOREIGN KEY ("organization_id","parent_id") REFERENCES "public"."project_tasks"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_key_idx" ON "projects" USING btree ("organization_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "project_tasks_number_idx" ON "project_tasks" USING btree ("organization_id","project_id","number");--> statement-breakpoint
CREATE INDEX "project_tasks_parent_idx" ON "project_tasks" USING btree ("organization_id","parent_id");--> statement-breakpoint
CREATE INDEX "project_tasks_references_idx" ON "project_tasks" USING gin ("references" jsonb_path_ops);