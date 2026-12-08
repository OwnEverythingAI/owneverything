ALTER TABLE "documents" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "position" text DEFAULT 'a0' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "cover" jsonb;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "revision_mode" text DEFAULT 'checkpoint' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "updated_at" text;--> statement-breakpoint
ALTER TABLE "document_comment_threads" ADD COLUMN "anchor_quote" text;--> statement-breakpoint
ALTER TABLE "document_comment_threads" ADD COLUMN "anchor_prefix" text;--> statement-breakpoint
ALTER TABLE "document_comment_threads" ADD COLUMN "anchor_suffix" text;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_org_space_id_idx" ON "documents" USING btree ("organization_id","space_id","id");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_parent_space_fk" FOREIGN KEY ("organization_id","space_id","parent_id") REFERENCES "public"."documents"("organization_id","space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "documents_space_parent_pos_idx" ON "documents" USING btree ("organization_id","space_id","parent_id","position","id");