CREATE TABLE "workspace_suppression_mirrors" (
	"organization_id" text NOT NULL,
	"suppression_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"mirrored_at" timestamp with time zone,
	CONSTRAINT "workspace_suppression_mirrors_organization_id_suppression_id_pk" PRIMARY KEY("organization_id","suppression_id")
);
--> statement-breakpoint
CREATE INDEX "workspace_suppression_mirrors_due_idx" ON "workspace_suppression_mirrors" USING btree ("organization_id","status","next_attempt_at");