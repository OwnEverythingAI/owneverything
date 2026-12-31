CREATE TABLE "workspace_ui_plugin_revision_events" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"plugin_slug" text NOT NULL,
	"revision_id" text,
	"revision_number" integer,
	"event_kind" text NOT NULL,
	"content_sha256" text,
	"capabilities_snapshot_json" jsonb,
	"actor_user_id" text,
	"actor_kind" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_ui_plugin_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"revision_number" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"sdk_version" integer DEFAULT 1 NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"proposed_name" text,
	"proposed_description" text,
	"proposed_icon" text,
	"capabilities_json" jsonb DEFAULT '{"actions":[]}'::jsonb NOT NULL,
	"css_body" text DEFAULT '' NOT NULL,
	"js_body" text NOT NULL,
	"content_sha256" text NOT NULL,
	"byte_size" integer NOT NULL,
	"authored_by_actor_kind" text NOT NULL,
	"authored_by_actor_id" text NOT NULL,
	"approved_by_user_id" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_ui_plugins" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" text DEFAULT 'chart' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"active_revision_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workspace_ui_plugin_rev_events_org_plugin_idx" ON "workspace_ui_plugin_revision_events" USING btree ("organization_id","plugin_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_ui_plugin_revisions_plugin_rev_idx" ON "workspace_ui_plugin_revisions" USING btree ("plugin_id","revision_number");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_ui_plugin_revisions_org_plugin_id_idx" ON "workspace_ui_plugin_revisions" USING btree ("organization_id","plugin_id","id");--> statement-breakpoint
CREATE INDEX "workspace_ui_plugin_revisions_org_status_idx" ON "workspace_ui_plugin_revisions" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_ui_plugins_org_slug_idx" ON "workspace_ui_plugins" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_ui_plugins_org_id_idx" ON "workspace_ui_plugins" USING btree ("organization_id","id");--> statement-breakpoint
CREATE INDEX "workspace_ui_plugins_org_enabled_idx" ON "workspace_ui_plugins" USING btree ("organization_id","enabled");--> statement-breakpoint
ALTER TABLE "workspace_ui_plugin_revisions" ADD CONSTRAINT "workspace_ui_plugin_revisions_org_plugin_fk" FOREIGN KEY ("organization_id","plugin_id") REFERENCES "public"."workspace_ui_plugins"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_ui_plugins" ADD CONSTRAINT "workspace_ui_plugins_active_revision_fk" FOREIGN KEY ("organization_id","id","active_revision_id") REFERENCES "public"."workspace_ui_plugin_revisions"("organization_id","plugin_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;