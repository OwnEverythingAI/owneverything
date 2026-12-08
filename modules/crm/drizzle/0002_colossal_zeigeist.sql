CREATE TABLE "crm_attribute_definitions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"type" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"required" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_attr_defs_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_attribute_values" (
	"organization_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"attribute_id" uuid NOT NULL,
	"value_order" integer DEFAULT 0 NOT NULL,
	"text_val" text,
	"num_val" double precision,
	"date_val" timestamp with time zone,
	"bool_val" boolean,
	"ref_val" uuid,
	"ref_kind" text,
	CONSTRAINT "crm_attr_vals_pk" PRIMARY KEY("organization_id","target_kind","target_id","attribute_id","value_order")
);
--> statement-breakpoint
CREATE TABLE "crm_custom_records" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"title" text NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_custom_rec_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_enrichment_jobs" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"error" text,
	"result" jsonb,
	"requested_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "crm_enrich_jobs_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_list_entries" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"stage_option_id" text,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_list_entries_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_list_views" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"list_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scope" text NOT NULL,
	"owner_id" text NOT NULL,
	"layout" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_list_views_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_lists" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_object_id" uuid,
	"description" text,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_lists_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_objects" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"singular_name" text NOT NULL,
	"plural_name" text NOT NULL,
	"icon" text,
	"is_system" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_objects_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "favicon_url" text;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "enriched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "attributes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_contact_profiles" ADD COLUMN "enriched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "crm_contact_profiles" ADD COLUMN "attributes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "custom_attributes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_attribute_values" ADD CONSTRAINT "crm_attr_vals_def_fk" FOREIGN KEY ("organization_id","attribute_id") REFERENCES "public"."crm_attribute_definitions"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_custom_records" ADD CONSTRAINT "crm_custom_rec_obj_fk" FOREIGN KEY ("organization_id","object_id") REFERENCES "public"."crm_objects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_list_entries" ADD CONSTRAINT "crm_list_entries_list_fk" FOREIGN KEY ("organization_id","list_id") REFERENCES "public"."crm_lists"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_list_views" ADD CONSTRAINT "crm_list_views_list_fk" FOREIGN KEY ("organization_id","list_id") REFERENCES "public"."crm_lists"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "crm_attr_defs_scope_key_uidx" ON "crm_attribute_definitions" USING btree ("organization_id","scope_kind","scope_id","key");--> statement-breakpoint
CREATE INDEX "crm_attr_defs_scope_pos_idx" ON "crm_attribute_definitions" USING btree ("organization_id","scope_kind","scope_id","position");--> statement-breakpoint
CREATE INDEX "crm_attr_vals_text_idx" ON "crm_attribute_values" USING btree ("organization_id","attribute_id","text_val","target_id");--> statement-breakpoint
CREATE INDEX "crm_attr_vals_num_idx" ON "crm_attribute_values" USING btree ("organization_id","attribute_id","num_val","target_id");--> statement-breakpoint
CREATE INDEX "crm_attr_vals_date_idx" ON "crm_attribute_values" USING btree ("organization_id","attribute_id","date_val","target_id");--> statement-breakpoint
CREATE INDEX "crm_attr_vals_bool_idx" ON "crm_attribute_values" USING btree ("organization_id","attribute_id","bool_val","target_id");--> statement-breakpoint
CREATE INDEX "crm_attr_vals_ref_idx" ON "crm_attribute_values" USING btree ("organization_id","attribute_id","ref_val","target_id");--> statement-breakpoint
CREATE INDEX "crm_custom_rec_obj_idx" ON "crm_custom_records" USING btree ("organization_id","object_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "crm_enrich_jobs_status_idx" ON "crm_enrichment_jobs" USING btree ("status","lease_expires_at","created_at");--> statement-breakpoint
CREATE INDEX "crm_enrich_jobs_target_idx" ON "crm_enrichment_jobs" USING btree ("organization_id","target_kind","target_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_enrich_jobs_active_uidx" ON "crm_enrichment_jobs" USING btree ("organization_id","target_kind","target_id") WHERE status in ('pending', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "crm_list_entries_target_uidx" ON "crm_list_entries" USING btree ("organization_id","list_id","target_kind","target_id");--> statement-breakpoint
CREATE INDEX "crm_list_entries_stage_idx" ON "crm_list_entries" USING btree ("organization_id","list_id","stage_option_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_lists_slug_uidx" ON "crm_lists" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_objects_slug_uidx" ON "crm_objects" USING btree ("organization_id","slug");