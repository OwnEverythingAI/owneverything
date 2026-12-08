CREATE INDEX "support_tickets_assignee_idx" ON "support_tickets" USING btree ("organization_id","assignee_id","id");--> statement-breakpoint
CREATE INDEX "support_tickets_priority_idx" ON "support_tickets" USING btree ("organization_id","priority","id");--> statement-breakpoint
CREATE INDEX "support_tickets_queue_idx" ON "support_tickets" USING btree ("organization_id","queue","id");--> statement-breakpoint
CREATE INDEX "support_tickets_company_idx" ON "support_tickets" USING btree ("organization_id","company_id","id");