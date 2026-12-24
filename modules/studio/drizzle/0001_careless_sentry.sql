CREATE TABLE "studio_assets" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"storage_version_id" text,
	"etag" text,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"codec_summary" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_assets_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_destinations" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"target_platform" text NOT NULL,
	"external_channel_id" text NOT NULL,
	"canonical_platform_account_id" text,
	"identity_confidence" text DEFAULT 'unverified' NOT NULL,
	"handle" text,
	"display_name" text NOT NULL,
	"avatar_url" text,
	"capabilities_json" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"dry_run_only" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_destinations_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_draft_assets" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"role" text DEFAULT 'primary' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"alt_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_draft_assets_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_publication_assets" (
	"organization_id" text NOT NULL,
	"publication_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	CONSTRAINT "studio_publication_assets_pk" PRIMARY KEY("organization_id","publication_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "studio_publication_attempts" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"checkpoint_encrypted" text,
	"idempotency_key" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "studio_publication_attempts_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "studio_publications" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"batch_id" uuid,
	"external_key" text,
	"batch_tag" text,
	"draft_id" uuid NOT NULL,
	"destination_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"authorization_generation" integer NOT NULL,
	"pinned_external_account_id" text,
	"pinned_external_channel_id" text NOT NULL,
	"scheduling_mode" text DEFAULT 'publish_now' NOT NULL,
	"scheduled_for" timestamp with time zone,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"payload_snapshot_json" jsonb NOT NULL,
	"content_fingerprint" text NOT NULL,
	"execution_authorization_id" uuid,
	"status" text DEFAULT 'prepared' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"external_post_id" text,
	"external_post_url" text,
	"receipts_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"warnings_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"last_error_code" text,
	"last_error_summary" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"approved_by" text,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_publications_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "studio_publications_exec_auth_required_chk" CHECK ("studio_publications"."status" not in ('queued', 'scheduled', 'dispatching', 'processing', 'scheduled_in_provider', 'requires_user_action', 'published', 'dry_run_succeeded', 'uncertain') or "studio_publications"."execution_authorization_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "studio_publisher_connections" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_mode" text NOT NULL,
	"auth_mode" text NOT NULL,
	"label" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"base_url" text,
	"credentials_encrypted" text NOT NULL,
	"secret_version" integer DEFAULT 1 NOT NULL,
	"authorization_generation" integer DEFAULT 1 NOT NULL,
	"external_account_id" text,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "studio_publisher_connections_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "studio_drafts" ADD COLUMN "external_key" text;--> statement-breakpoint
ALTER TABLE "studio_drafts" ADD COLUMN "batch_tag" text;--> statement-breakpoint
ALTER TABLE "studio_destinations" ADD CONSTRAINT "studio_destinations_connection_fk" FOREIGN KEY ("organization_id","connection_id") REFERENCES "public"."studio_publisher_connections"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_draft_assets" ADD CONSTRAINT "studio_draft_assets_draft_fk" FOREIGN KEY ("organization_id","draft_id") REFERENCES "public"."studio_drafts"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_draft_assets" ADD CONSTRAINT "studio_draft_assets_asset_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."studio_assets"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publication_assets" ADD CONSTRAINT "studio_publication_assets_pub_fk" FOREIGN KEY ("organization_id","publication_id") REFERENCES "public"."studio_publications"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publication_assets" ADD CONSTRAINT "studio_publication_assets_asset_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."studio_assets"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publication_attempts" ADD CONSTRAINT "studio_publication_attempts_pub_fk" FOREIGN KEY ("organization_id","publication_id") REFERENCES "public"."studio_publications"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publications" ADD CONSTRAINT "studio_publications_draft_fk" FOREIGN KEY ("organization_id","draft_id") REFERENCES "public"."studio_drafts"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publications" ADD CONSTRAINT "studio_publications_destination_fk" FOREIGN KEY ("organization_id","destination_id") REFERENCES "public"."studio_destinations"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_publications" ADD CONSTRAINT "studio_publications_connection_fk" FOREIGN KEY ("organization_id","connection_id") REFERENCES "public"."studio_publisher_connections"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "studio_assets_org_status_updated_idx" ON "studio_assets" USING btree ("organization_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "studio_assets_org_kind_status_idx" ON "studio_assets" USING btree ("organization_id","kind","status");--> statement-breakpoint
CREATE INDEX "studio_assets_org_status_expires_idx" ON "studio_assets" USING btree ("organization_id","status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "studio_destinations_conn_platform_channel_uidx" ON "studio_destinations" USING btree ("organization_id","connection_id","target_platform","external_channel_id");--> statement-breakpoint
CREATE INDEX "studio_destinations_org_platform_canonical_idx" ON "studio_destinations" USING btree ("organization_id","target_platform","canonical_platform_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "studio_draft_assets_unique_role_uidx" ON "studio_draft_assets" USING btree ("organization_id","draft_id","asset_id","role");--> statement-breakpoint
CREATE INDEX "studio_draft_assets_org_draft_order_idx" ON "studio_draft_assets" USING btree ("organization_id","draft_id","sort_order");--> statement-breakpoint
CREATE INDEX "studio_draft_assets_org_asset_idx" ON "studio_draft_assets" USING btree ("organization_id","asset_id");--> statement-breakpoint
CREATE INDEX "studio_publication_assets_org_asset_idx" ON "studio_publication_assets" USING btree ("organization_id","asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "studio_publication_attempts_pub_num_uidx" ON "studio_publication_attempts" USING btree ("organization_id","publication_id","attempt_number");--> statement-breakpoint
CREATE INDEX "studio_publication_attempts_idempotency_idx" ON "studio_publication_attempts" USING btree ("organization_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "studio_publications_org_external_key_uidx" ON "studio_publications" USING btree ("organization_id","external_key") WHERE "studio_publications"."external_key" is not null;--> statement-breakpoint
CREATE INDEX "studio_publications_org_status_scheduled_idx" ON "studio_publications" USING btree ("organization_id","status","scheduled_for");--> statement-breakpoint
CREATE INDEX "studio_publications_org_status_next_attempt_idx" ON "studio_publications" USING btree ("organization_id","status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "studio_publications_org_status_lease_idx" ON "studio_publications" USING btree ("organization_id","status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "studio_publications_org_batch_status_idx" ON "studio_publications" USING btree ("organization_id","batch_tag","status");--> statement-breakpoint
CREATE INDEX "studio_publications_org_draft_created_idx" ON "studio_publications" USING btree ("organization_id","draft_id","created_at");--> statement-breakpoint
CREATE INDEX "studio_publisher_connections_org_provider_status_idx" ON "studio_publisher_connections" USING btree ("organization_id","provider","status");--> statement-breakpoint
CREATE UNIQUE INDEX "studio_drafts_org_external_key_uidx" ON "studio_drafts" USING btree ("organization_id","external_key") WHERE "studio_drafts"."external_key" is not null;--> statement-breakpoint
CREATE INDEX "studio_drafts_org_batch_tag_idx" ON "studio_drafts" USING btree ("organization_id","batch_tag");