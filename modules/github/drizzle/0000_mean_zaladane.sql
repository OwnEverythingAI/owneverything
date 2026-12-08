CREATE TABLE "github_items" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_key" text NOT NULL,
	"number" integer,
	"title" text NOT NULL,
	"body" text,
	"body_truncated" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"merged" boolean DEFAULT false NOT NULL,
	"author_login" text,
	"url" text NOT NULL,
	"head_ref" text,
	"head_sha" text,
	"tag" text,
	"target" text,
	"workflow_name" text,
	"conclusion" text,
	"requested_reviewers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"occurred_at" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "github_items_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "github_links" (
	"organization_id" text NOT NULL,
	"item_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"linked_by" jsonb NOT NULL,
	"linked_at" text NOT NULL,
	"removed_at" text,
	"merged_event_at" text,
	CONSTRAINT "github_links_organization_id_item_id_target_type_target_id_pk" PRIMARY KEY("organization_id","item_id","target_type","target_id")
);
--> statement-breakpoint
CREATE TABLE "github_member_logins" (
	"organization_id" text NOT NULL,
	"member_id" text NOT NULL,
	"login" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "github_member_logins_organization_id_member_id_pk" PRIMARY KEY("organization_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "github_repositories" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"full_name" text NOT NULL,
	"hook_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_link" boolean DEFAULT true NOT NULL,
	"created_by" text NOT NULL,
	"created_at" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "github_repositories_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "github_events" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"delivery_id" text NOT NULL,
	"action" text NOT NULL,
	"identity" text NOT NULL,
	"occurred_at" text NOT NULL,
	"received_at" text NOT NULL,
	CONSTRAINT "github_events_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "github_items" ADD CONSTRAINT "github_items_repository_fk" FOREIGN KEY ("organization_id","repository_id") REFERENCES "public"."github_repositories"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_links" ADD CONSTRAINT "github_links_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "public"."github_items"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_events" ADD CONSTRAINT "github_events_item_fk" FOREIGN KEY ("organization_id","item_id") REFERENCES "public"."github_items"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_item_identity_idx" ON "github_items" USING btree ("organization_id","repository_id","kind","external_key");--> statement-breakpoint
CREATE INDEX "github_item_recent_idx" ON "github_items" USING btree ("organization_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "github_link_target_idx" ON "github_links" USING btree ("organization_id","target_type","target_id");--> statement-breakpoint
CREATE UNIQUE INDEX "github_repository_name_idx" ON "github_repositories" USING btree ("organization_id","full_name");--> statement-breakpoint
CREATE UNIQUE INDEX "github_event_delivery_idx" ON "github_events" USING btree ("organization_id","delivery_id");--> statement-breakpoint
CREATE UNIQUE INDEX "github_event_identity_idx" ON "github_events" USING btree ("organization_id","repository_id","identity");--> statement-breakpoint
CREATE INDEX "github_event_item_idx" ON "github_events" USING btree ("organization_id","item_id","occurred_at");