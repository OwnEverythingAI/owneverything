ALTER TABLE "agents_attempts" DROP CONSTRAINT "agents_attempts_one_run";--> statement-breakpoint
ALTER TABLE "agents_attempts" DROP CONSTRAINT "agents_attempts_organization_id_run_id_agents_runs_organization_id_id_fk";--> statement-breakpoint
ALTER TABLE "agents_attempts" DROP CONSTRAINT "agents_attempts_drafting_run_fkey";--> statement-breakpoint
ALTER TABLE "agents_attempts" ALTER COLUMN "run_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agents_attempts" DROP COLUMN "drafting_run_id";--> statement-breakpoint
ALTER TABLE "agents_onboarding" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agents_drafting_bindings" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agents_drafting_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agents_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "agents_onboarding" CASCADE;--> statement-breakpoint
DROP TABLE "agents_drafting_bindings" CASCADE;--> statement-breakpoint
DROP TABLE "agents_drafting_runs" CASCADE;--> statement-breakpoint
DROP TABLE "agents_runs" CASCADE;
