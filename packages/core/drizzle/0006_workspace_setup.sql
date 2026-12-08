CREATE TABLE "workspace_setup" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Existing workspaces must never become claimable after upgrading.
INSERT INTO "workspace_setup" ("organization_id")
SELECT DISTINCT "organization_id" FROM "memberships";
