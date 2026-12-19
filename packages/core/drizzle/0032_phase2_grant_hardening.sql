ALTER TABLE "workspace_grant_reservations" ALTER COLUMN "amount_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "workspace_grant_reservations" ADD COLUMN "revocation_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_grant_state" ADD COLUMN "revoked_at" timestamp with time zone;