import { z } from "zod";
import { RecordReference } from "./records.ts";

export const WorkspaceSearchRow = z.strictObject({
  reference: RecordReference,
  title: z.string().min(1).max(200),
  description: z.string().max(500).default(""),
});
export const WorkspaceSearchPage = z.strictObject({
  rows: z.array(WorkspaceSearchRow).max(100),
  nextCursor: z.string().min(1).max(4000).nullable(),
});
export type WorkspaceSearchRow = z.infer<typeof WorkspaceSearchRow>;
export type WorkspaceSearchPage = z.infer<typeof WorkspaceSearchPage>;
