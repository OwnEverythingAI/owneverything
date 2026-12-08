CREATE TABLE "source_baselines" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"main" text,
	"manifest_checksum" text NOT NULL,
	"adapter" text NOT NULL,
	"history" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_candidates" (
	"organization_id" text NOT NULL,
	"id" text NOT NULL,
	"request_id" uuid,
	"revision" text NOT NULL,
	"base_revision" text NOT NULL,
	"author" jsonb NOT NULL,
	"summary" text NOT NULL,
	"status" text NOT NULL,
	"stale_reason" text,
	"review" jsonb,
	"approved_by" text,
	"approved_revision" text,
	"approved_main" text,
	"approved_manifest_checksum" text,
	"approved_at" timestamp with time zone,
	"closed_by" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "source_candidates_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "source_publications" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"expected_main" text,
	"lease_expires_at" timestamp with time zone,
	"message" text,
	"release_id" uuid,
	"finished_at" timestamp with time zone,
	"version" integer NOT NULL,
	CONSTRAINT "source_publications_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "source_releases" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"from_revision" text,
	"to_revision" text NOT NULL,
	"published_by" text NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"manifest_checksum" text NOT NULL,
	CONSTRAINT "source_releases_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE INDEX "source_candidates_status_idx" ON "source_candidates" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "source_publications_active_idx" ON "source_publications" USING btree ("organization_id") WHERE status in ('queued', 'promoting');--> statement-breakpoint
CREATE INDEX "source_publications_requested_idx" ON "source_publications" USING btree ("organization_id","requested_at");--> statement-breakpoint
CREATE UNIQUE INDEX "source_releases_candidate_idx" ON "source_releases" USING btree ("organization_id","candidate_id");--> statement-breakpoint
CREATE INDEX "source_releases_published_idx" ON "source_releases" USING btree ("organization_id","published_at");