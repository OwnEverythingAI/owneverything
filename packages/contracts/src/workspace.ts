import { z } from "zod";
import { Id } from "./entities.ts";
import { ListRecords, RecordId } from "./crm.ts";

/**
 * Core workspace actions over shared entities (ADR 0014). Modules list
 * companies and members through `workspace.*` instead of querying core tables.
 */
export const WorkspaceMember = z.object({ id: Id, name: z.string() });
export const WorkspaceCompany = z.object({ id: RecordId, name: z.string() });
export const ListWorkspaceCompanies = ListRecords;
/** Member IDs come from the identity provider, so `after` is any member ID. */
export const ListWorkspaceMembers = z.strictObject({
  limit: z.number().int().min(1).max(100).default(50),
  after: z.string().min(1).optional(),
});
