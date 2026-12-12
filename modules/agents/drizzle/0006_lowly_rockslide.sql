ALTER TABLE "agents_profiles" ADD COLUMN "execution_target" text DEFAULT 'cloud' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents_runs" ADD COLUMN "execution_target" text DEFAULT 'cloud' NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_runs_status_target_created" ON "agents_runs" USING btree ("organization_id","status","execution_target","created_at");