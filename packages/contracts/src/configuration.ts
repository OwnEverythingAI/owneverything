import { z } from "zod";
import { Actor, Id } from "./entities.ts";
export const ConfigurationReference = z.strictObject({
  revisionId: Id,
  schemaVersion: z.number().int().positive(),
});
export const ConfigurationRevision = z.object({
  id: Id,
  organizationId: Id,
  key: z.string(),
  revision: z.number().int().positive(),
  schemaVersion: z.number().int().positive(),
  content: z.unknown(),
  actor: Actor,
  createdAt: z.string(),
  receiptKey: z.string(),
});
