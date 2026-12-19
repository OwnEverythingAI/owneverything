ALTER TABLE "broadcast_campaigns" DROP CONSTRAINT "broadcast_campaigns_status_chk";--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD COLUMN "execution_authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" ADD CONSTRAINT "broadcast_campaigns_status_chk" CHECK ("broadcast_campaigns"."status" in ('draft', 'scheduled', 'sending', 'paused', 'paused_circuit_breaker', 'paused_policy_revoked', 'sent', 'cancelled')) NOT VALID;--> statement-breakpoint
ALTER TABLE "broadcast_campaigns" VALIDATE CONSTRAINT "broadcast_campaigns_status_chk";