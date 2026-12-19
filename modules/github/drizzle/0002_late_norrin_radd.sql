CREATE TABLE "github_entitlement_nonces" (
	"organization_id" text NOT NULL,
	"nonce_hash" text NOT NULL,
	"expires_at" text NOT NULL,
	CONSTRAINT "github_entitlement_nonces_organization_id_nonce_hash_pk" PRIMARY KEY("organization_id","nonce_hash")
);
--> statement-breakpoint
ALTER TABLE "github_installations" ADD COLUMN "sync_prs_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "github_items" ADD COLUMN "checks_conclusion" text;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD COLUMN "installation_available" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "github_repositories" ADD COLUMN "workspace_selected" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "github_entitlement_nonce_expires_idx" ON "github_entitlement_nonces" USING btree ("expires_at");