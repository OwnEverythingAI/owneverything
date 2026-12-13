CREATE TABLE "studio_campaigns" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"goal" text,
	"default_utm_campaign" text,
	"status" text DEFAULT 'planning' NOT NULL,
	"start_date" timestamp with time zone,
	"end_date" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_campaigns_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_drafts" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"campaign_id" uuid,
	"channel" text NOT NULL,
	"format" text DEFAULT 'post' NOT NULL,
	"title" text NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"body_json" jsonb DEFAULT '{"sections":[],"hashtags":[]}'::jsonb NOT NULL,
	"memory_refs_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"utm_link_id" uuid,
	"utm_url" text,
	"scheduled_for" timestamp with time zone,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"status" text DEFAULT 'idea' NOT NULL,
	"exported_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_drafts_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_learning_promotions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"draft_id" uuid,
	"campaign_id" uuid,
	"kind" text DEFAULT 'learning' NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"scope_kind" text DEFAULT 'workspace' NOT NULL,
	"scope_id" text,
	"scope_label" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"change_note" text,
	"status" text DEFAULT 'proposed' NOT NULL,
	"memory_entry_id" uuid,
	"receipt_key" text,
	"proposed_by_kind" text NOT NULL,
	"proposed_by_id" text NOT NULL,
	"promoted_by" text,
	"promoted_at" timestamp with time zone,
	"rejected_by" text,
	"rejected_at" timestamp with time zone,
	"rejection_note" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_learning_promotions_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_utm_links" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"campaign_id" uuid,
	"label" text NOT NULL,
	"destination_type" text NOT NULL,
	"capture_form_id" uuid,
	"capture_form_slug" text,
	"base_url" text NOT NULL,
	"utm_source" text NOT NULL,
	"utm_medium" text NOT NULL,
	"utm_campaign" text NOT NULL,
	"utm_term" text,
	"utm_content" text,
	"built_url" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_utm_links_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "studio_drafts" ADD CONSTRAINT "studio_drafts_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."studio_campaigns"("organization_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_drafts" ADD CONSTRAINT "studio_drafts_utm_link_fk" FOREIGN KEY ("organization_id","utm_link_id") REFERENCES "public"."studio_utm_links"("organization_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_learning_promotions" ADD CONSTRAINT "studio_learning_promotions_draft_fk" FOREIGN KEY ("organization_id","draft_id") REFERENCES "public"."studio_drafts"("organization_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_learning_promotions" ADD CONSTRAINT "studio_learning_promotions_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."studio_campaigns"("organization_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_utm_links" ADD CONSTRAINT "studio_utm_links_campaign_fk" FOREIGN KEY ("organization_id","campaign_id") REFERENCES "public"."studio_campaigns"("organization_id","id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "studio_campaigns_org_status_updated_idx" ON "studio_campaigns" USING btree ("organization_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "studio_drafts_org_scheduled_idx" ON "studio_drafts" USING btree ("organization_id","scheduled_for","id");--> statement-breakpoint
CREATE INDEX "studio_drafts_org_status_updated_idx" ON "studio_drafts" USING btree ("organization_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "studio_drafts_org_channel_status_idx" ON "studio_drafts" USING btree ("organization_id","channel","status");--> statement-breakpoint
CREATE INDEX "studio_drafts_org_campaign_idx" ON "studio_drafts" USING btree ("organization_id","campaign_id");--> statement-breakpoint
CREATE INDEX "studio_learning_promotions_org_status_updated_idx" ON "studio_learning_promotions" USING btree ("organization_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "studio_learning_promotions_org_draft_idx" ON "studio_learning_promotions" USING btree ("organization_id","draft_id");--> statement-breakpoint
CREATE INDEX "studio_utm_links_org_campaign_created_idx" ON "studio_utm_links" USING btree ("organization_id","campaign_id","created_at");--> statement-breakpoint
CREATE INDEX "studio_utm_links_org_slug_idx" ON "studio_utm_links" USING btree ("organization_id","capture_form_slug");