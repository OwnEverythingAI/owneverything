ALTER TABLE "crm_enrichment_jobs" ALTER COLUMN "domain" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "crm_company_profiles" ADD COLUMN "place_id" text;--> statement-breakpoint
ALTER TABLE "crm_enrichment_jobs" ADD COLUMN "adapter" text DEFAULT 'domain_html' NOT NULL;--> statement-breakpoint
ALTER TABLE "crm_enrichment_jobs" ADD COLUMN "query" text;--> statement-breakpoint
ALTER TABLE "crm_enrichment_jobs" ADD COLUMN "csv_row" jsonb;