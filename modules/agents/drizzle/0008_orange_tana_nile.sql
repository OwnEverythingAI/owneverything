ALTER TABLE "agents_runs" ADD COLUMN "redraft_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents_runs" ADD COLUMN "redrafted_from_approval_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_runs_redraft_approval_idx" ON "agents_runs" USING btree ("organization_id","redrafted_from_approval_id") WHERE "agents_runs"."redrafted_from_approval_id" is not null;