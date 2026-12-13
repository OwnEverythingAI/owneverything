CREATE TABLE "send_barrier_resolutions" (
	"organization_id" text NOT NULL,
	"barrier_id" text NOT NULL,
	"replayed_count" integer DEFAULT 0 NOT NULL,
	"resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_barrier_resolutions_organization_id_barrier_id_pk" PRIMARY KEY("organization_id","barrier_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_replayed_suppressions" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"channel" text NOT NULL,
	"match_kind" text NOT NULL,
	"target_normalized" text NOT NULL,
	"scope" text NOT NULL,
	"reason" text NOT NULL,
	"source_event_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workspace_replayed_suppressions_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_replayed_suppressions_org_event_idx" ON "workspace_replayed_suppressions" USING btree ("organization_id","source_event_id");--> statement-breakpoint
CREATE INDEX "workspace_replayed_suppressions_org_target_idx" ON "workspace_replayed_suppressions" USING btree ("organization_id","target_normalized");