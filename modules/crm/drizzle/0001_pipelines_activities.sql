CREATE TABLE "crm_activities" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"content" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"participant_ids" uuid[] DEFAULT '{}' NOT NULL,
	"due_date" date,
	"assignee_id" text,
	"completed_at" timestamp with time zone,
	"author" jsonb NOT NULL,
	"author_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "crm_activities_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_activity_revisions" (
	"organization_id" text NOT NULL,
	"activity_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"editor" jsonb NOT NULL,
	"edited_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_activity_revisions_organization_id_activity_id_version_pk" PRIMARY KEY("organization_id","activity_id","version")
);
--> statement-breakpoint
CREATE TABLE "crm_company_profiles" (
	"organization_id" text NOT NULL,
	"company_id" uuid NOT NULL,
	"domain" text,
	"domain_key" text,
	"industry" text,
	"size_band" text,
	"address" jsonb,
	CONSTRAINT "crm_company_profiles_organization_id_company_id_pk" PRIMARY KEY("organization_id","company_id")
);
--> statement-breakpoint
CREATE TABLE "crm_contact_company_history" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"from_company_id" uuid,
	"to_company_id" uuid,
	"actor" jsonb NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_contact_company_history_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_contact_profiles" (
	"organization_id" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"title" text,
	"additional_emails" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"email_keys" text[] DEFAULT '{}' NOT NULL,
	"phones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"merged_into_id" uuid,
	"merged_at" timestamp with time zone,
	CONSTRAINT "crm_contact_profiles_organization_id_contact_id_pk" PRIMARY KEY("organization_id","contact_id")
);
--> statement-breakpoint
CREATE TABLE "crm_deal_contacts" (
	"organization_id" text NOT NULL,
	"deal_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"role" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "crm_deal_contacts_organization_id_deal_id_contact_id_pk" PRIMARY KEY("organization_id","deal_id","contact_id")
);
--> statement-breakpoint
CREATE TABLE "crm_deal_views" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"layout" text NOT NULL,
	"filters" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "crm_deal_views_organization_id_user_id_id_pk" PRIMARY KEY("organization_id","user_id","id")
);
--> statement-breakpoint
CREATE TABLE "crm_record_links" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"target_module" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"origin" text NOT NULL,
	"actor" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_record_links_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "stage_key" text;--> statement-breakpoint
UPDATE "crm_deals" SET "stage_key" = "stage";--> statement-breakpoint
ALTER TABLE "crm_deals" ALTER COLUMN "stage_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "owner_id" text;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "expected_close_date" date;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "probability" integer;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "crm_deals" ADD COLUMN "lost_reason" text;--> statement-breakpoint
ALTER TABLE "crm_activity_revisions" ADD CONSTRAINT "crm_activity_revisions_organization_id_activity_id_crm_activities_organization_id_id_fk" FOREIGN KEY ("organization_id","activity_id") REFERENCES "public"."crm_activities"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD CONSTRAINT "crm_company_profiles_organization_id_company_id_companies_organization_id_id_fk" FOREIGN KEY ("organization_id","company_id") REFERENCES "public"."companies"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_contact_profiles" ADD CONSTRAINT "crm_contact_profiles_organization_id_contact_id_contacts_organization_id_id_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_deal_contacts" ADD CONSTRAINT "crm_deal_contacts_organization_id_deal_id_crm_deals_organization_id_id_fk" FOREIGN KEY ("organization_id","deal_id") REFERENCES "public"."crm_deals"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_deal_contacts" ADD CONSTRAINT "crm_deal_contacts_organization_id_contact_id_contacts_organization_id_id_fk" FOREIGN KEY ("organization_id","contact_id") REFERENCES "public"."contacts"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_activities_subject_idx" ON "crm_activities" USING btree ("organization_id","subject_type","subject_id","occurred_at");--> statement-breakpoint
CREATE INDEX "crm_activities_participants_idx" ON "crm_activities" USING gin ("participant_ids");--> statement-breakpoint
CREATE INDEX "crm_activities_reminder_idx" ON "crm_activities" USING btree ("organization_id","assignee_id","due_date","id");--> statement-breakpoint
CREATE INDEX "crm_company_profiles_domain_idx" ON "crm_company_profiles" USING btree ("organization_id","domain_key");--> statement-breakpoint
CREATE INDEX "crm_contact_history_contact_idx" ON "crm_contact_company_history" USING btree ("organization_id","contact_id","changed_at");--> statement-breakpoint
CREATE INDEX "crm_contact_history_from_idx" ON "crm_contact_company_history" USING btree ("organization_id","from_company_id");--> statement-breakpoint
CREATE INDEX "crm_contact_history_to_idx" ON "crm_contact_company_history" USING btree ("organization_id","to_company_id");--> statement-breakpoint
CREATE INDEX "crm_contact_profiles_email_idx" ON "crm_contact_profiles" USING gin ("email_keys");--> statement-breakpoint
CREATE INDEX "crm_deal_contacts_contact_idx" ON "crm_deal_contacts" USING btree ("organization_id","contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_record_links_unique_idx" ON "crm_record_links" USING btree ("organization_id","subject_type","subject_id","target_module","target_type","target_id");--> statement-breakpoint
CREATE INDEX "crm_record_links_subject_idx" ON "crm_record_links" USING btree ("organization_id","subject_type","subject_id","created_at");--> statement-breakpoint
CREATE INDEX "crm_deals_stage_key_idx" ON "crm_deals" USING btree ("organization_id","stage_key","id");--> statement-breakpoint
CREATE INDEX "crm_deals_owner_idx" ON "crm_deals" USING btree ("organization_id","owner_id","id");--> statement-breakpoint
CREATE INDEX "crm_deals_company_idx" ON "crm_deals" USING btree ("organization_id","company_id","id");--> statement-breakpoint
CREATE INDEX "crm_deals_close_idx" ON "crm_deals" USING btree ("organization_id","expected_close_date","id");