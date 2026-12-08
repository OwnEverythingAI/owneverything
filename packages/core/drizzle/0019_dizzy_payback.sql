CREATE TABLE "workspace_external_links" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"module" text NOT NULL,
	"record_type" text NOT NULL,
	"record_id" text NOT NULL,
	"external_app_id" text NOT NULL,
	"external_app_slug" text,
	"external_type" text NOT NULL,
	"external_id" text NOT NULL,
	"title" text NOT NULL,
	"status" text,
	"badge_tone" text DEFAULT 'neutral' NOT NULL,
	"deep_link_url" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_external_links_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_external_links_unique_idx" ON "workspace_external_links" USING btree ("organization_id","external_app_id","external_type","external_id","module","record_type","record_id");--> statement-breakpoint
CREATE INDEX "workspace_external_links_record_idx" ON "workspace_external_links" USING btree ("organization_id","module","record_type","record_id");