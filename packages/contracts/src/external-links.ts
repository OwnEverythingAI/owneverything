import { z } from "zod";

const RecordSlug = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const RecordId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\s\u0000-\u001f\u007f]+$/);

const ExternalLinkHttpUrl = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }, "Deep link URL must use http or https");

/** Visual tone for status badges rendered on linked external record cards. */
export const ExternalLinkBadgeTone = z.enum([
  "neutral",
  "info",
  "success",
  "warning",
  "danger",
]);
export type ExternalLinkBadgeTone = z.infer<typeof ExternalLinkBadgeTone>;

/**
 * Generic link attaching an external system object (e.g. e-signature envelope,
 * booking, campaign) to any OwnEverything RecordReference (ADR 0070).
 */
export const WorkspaceExternalLink = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  module: RecordSlug,
  recordType: RecordSlug,
  recordId: RecordId,
  externalAppId: z.uuid(),
  externalAppSlug: z.string().optional(),
  externalType: z.string().trim().min(1).max(100),
  externalId: z.string().trim().min(1).max(200),
  title: z.string().trim().max(300),
  status: z.string().trim().max(100).nullable(),
  badgeTone: ExternalLinkBadgeTone,
  deepLinkUrl: z.string().max(1000).nullable(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceExternalLink = z.infer<typeof WorkspaceExternalLink>;

export const UpsertExternalLinkInput = z.strictObject({
  module: RecordSlug,
  recordType: RecordSlug,
  recordId: RecordId,
  externalAppId: z.uuid(),
  externalType: z.string().trim().min(1).max(100),
  externalId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(300),
  status: z.string().trim().max(100).nullable().optional(),
  badgeTone: ExternalLinkBadgeTone.default("neutral"),
  deepLinkUrl: ExternalLinkHttpUrl.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type UpsertExternalLinkInput = z.infer<typeof UpsertExternalLinkInput>;

export const ListExternalLinksInput = z.strictObject({
  module: RecordSlug.optional(),
  recordType: RecordSlug.optional(),
  recordId: RecordId.optional(),
  externalAppId: z.uuid().optional(),
  externalType: z.string().trim().min(1).max(100).optional(),
  externalId: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListExternalLinksInput = z.infer<typeof ListExternalLinksInput>;

export const DeleteExternalLinkInput = z.strictObject({
  id: z.uuid(),
});
export type DeleteExternalLinkInput = z.infer<typeof DeleteExternalLinkInput>;
