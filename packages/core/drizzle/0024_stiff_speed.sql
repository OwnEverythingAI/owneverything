CREATE TABLE "contact_suppressions" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"channel" text DEFAULT 'email' NOT NULL,
	"match_kind" text NOT NULL,
	"target_normalized" text NOT NULL,
	"scope" text NOT NULL,
	"reason" text NOT NULL,
	"consent_source" text,
	"source_event_id" text,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoke_reason" text,
	CONSTRAINT "contact_suppressions_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "email_barrier_clears" (
	"organization_id" text NOT NULL,
	"barrier_token" text NOT NULL,
	"cleared_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_by" text NOT NULL,
	CONSTRAINT "email_barrier_clears_organization_id_barrier_token_pk" PRIMARY KEY("organization_id","barrier_token")
);
--> statement-breakpoint
CREATE TABLE "email_dispatches" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"batch_id" uuid,
	"sender_id" uuid,
	"source_module" text NOT NULL,
	"source_record_id" text,
	"mail_lane" text NOT NULL,
	"transport" text NOT NULL,
	"from_address" text NOT NULL,
	"recipient_normalized" text NOT NULL,
	"recipient_domain" text NOT NULL,
	"subject" text NOT NULL,
	"approval_id" uuid,
	"approval_version" integer,
	"approval_content_version" integer,
	"approval_fingerprint" text,
	"metadata_json" jsonb,
	"status" text NOT NULL,
	"block_reason" text,
	"provider" text,
	"provider_message_id" text,
	"internet_message_id" text,
	"provider_thread_id" text,
	"error_code" text,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"reconciled_at" timestamp with time zone,
	"reconciled_by" text,
	CONSTRAINT "email_dispatches_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "email_senders" (
	"organization_id" text NOT NULL,
	"id" uuid NOT NULL,
	"sender_key" text NOT NULL,
	"module" text NOT NULL,
	"from_address" text NOT NULL,
	"domain" text NOT NULL,
	"mail_lane" text NOT NULL,
	"provider_kind" text NOT NULL,
	"transport" text NOT NULL,
	"is_root_domain" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending_dns' NOT NULL,
	"daily_cap" integer DEFAULT 10 NOT NULL,
	"ramp_stage" integer DEFAULT 1 NOT NULL,
	"sent_count_total" integer DEFAULT 0 NOT NULL,
	"bounced_count_total" integer DEFAULT 0 NOT NULL,
	"complained_count_total" integer DEFAULT 0 NOT NULL,
	"dns_checked_at" timestamp with time zone,
	"dns_status_json" jsonb,
	"circuit_breaker_reason" text,
	"circuit_breaker_paused" boolean DEFAULT false NOT NULL,
	"circuit_breaker_paused_at" timestamp with time zone,
	"cb_reset_sent_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_bounced_total" integer DEFAULT 0 NOT NULL,
	"cb_reset_complained_total" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_senders_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "edit_fingerprint" text;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "requester_kind" text DEFAULT 'agent' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "requester_id" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "batch_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "batch_label" text;--> statement-breakpoint
ALTER TABLE "workspace_approvals" ADD COLUMN "content_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_suppressions_active_uidx" ON "contact_suppressions" USING btree ("organization_id","channel","match_kind","target_normalized","scope") WHERE revoked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_suppressions_source_event_uidx" ON "contact_suppressions" USING btree ("organization_id","channel","source_event_id") WHERE source_event_id is not null;--> statement-breakpoint
CREATE INDEX "contact_suppressions_lookup_idx" ON "contact_suppressions" USING btree ("organization_id","channel","target_normalized","revoked_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_dispatches_idempotency_uidx" ON "email_dispatches" USING btree ("organization_id","idempotency_key") WHERE status IN ('claimed', 'accepted', 'uncertain');--> statement-breakpoint
CREATE INDEX "email_dispatches_lease_idx" ON "email_dispatches" USING btree ("organization_id","status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "email_dispatches_sender_claimed_idx" ON "email_dispatches" USING btree ("organization_id","sender_id","claimed_at");--> statement-breakpoint
CREATE INDEX "email_dispatches_recipient_claimed_idx" ON "email_dispatches" USING btree ("organization_id","recipient_normalized","claimed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_senders_key_uidx" ON "email_senders" USING btree ("organization_id","sender_key");--> statement-breakpoint
CREATE INDEX "workspace_approvals_batch_idx" ON "workspace_approvals" USING btree ("organization_id","batch_id","status","requested_at");--> statement-breakpoint
UPDATE "workspace_approvals" AS a
SET
  "requester_kind" = CASE
    WHEN a."agent_id" LIKE 'automation:%' THEN 'automation'
    WHEN a."agent_id" LIKE 'personal-ai:%' THEN
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM "personal_mcp_tokens" AS p
          WHERE p."organization_id" = a."organization_id"
            AND p."id" = substr(a."agent_id", length('personal-ai:') + 1)
        ) THEN 'personal_ai'
        ELSE 'agent'
      END
    WHEN a."agent_id" LIKE 'user:%' THEN 'user'
    ELSE 'agent'
  END,
  "requester_id" = CASE
    WHEN a."agent_id" LIKE 'automation:%' THEN substr(a."agent_id", length('automation:') + 1)
    WHEN a."agent_id" LIKE 'personal-ai:%' THEN
      COALESCE(
        (
          SELECT p."user_id"
          FROM "personal_mcp_tokens" AS p
          WHERE p."organization_id" = a."organization_id"
            AND p."id" = substr(a."agent_id", length('personal-ai:') + 1)
          LIMIT 1
        ),
        a."agent_id"
      )
    WHEN a."agent_id" LIKE 'user:%' THEN substr(a."agent_id", length('user:') + 1)
    ELSE a."agent_id"
  END
WHERE a."requester_id" = '';