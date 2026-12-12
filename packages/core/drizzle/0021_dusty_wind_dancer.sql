CREATE TABLE "workspace_custom_modules" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"singular_name" text DEFAULT 'Item' NOT NULL,
	"key_prefix" text DEFAULT 'MOD' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" text DEFAULT 'lightbulb' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"default_layout" text DEFAULT 'cards' NOT NULL,
	"status_field" text,
	"fields_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"agent_actions_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"playbook_json" jsonb,
	"automation_template_json" jsonb,
	"next_sequence" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_custom_records" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"module_id" text NOT NULL,
	"module_slug" text NOT NULL,
	"record_key" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text,
	"data_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_label" text,
	"source_url" text,
	"created_by" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_custom_records" ADD CONSTRAINT "workspace_custom_records_module_id_workspace_custom_modules_id_fk" FOREIGN KEY ("module_id") REFERENCES "public"."workspace_custom_modules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_custom_modules_org_slug_idx" ON "workspace_custom_modules" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE INDEX "workspace_custom_modules_org_enabled_idx" ON "workspace_custom_modules" USING btree ("organization_id","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_custom_records_org_module_key_idx" ON "workspace_custom_records" USING btree ("organization_id","module_id","record_key");--> statement-breakpoint
CREATE INDEX "workspace_custom_records_org_slug_status_idx" ON "workspace_custom_records" USING btree ("organization_id","module_slug","status");--> statement-breakpoint
CREATE INDEX "workspace_custom_records_org_slug_updated_idx" ON "workspace_custom_records" USING btree ("organization_id","module_slug","updated_at");