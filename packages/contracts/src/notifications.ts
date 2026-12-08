import { z } from "zod";
import { Id } from "./entities.ts";
import { RecordReference } from "./records.ts";

/**
 * Unified in-app notifications (ADR 0054). Core owns the store; any installed
 * plugin's server code creates notifications through
 * `workspace.notification.create`. A notification is a short pointer to a
 * record, never a copy of its content: the deep link resolves through the
 * target module's own permission checks.
 */

/** The installed plugin that produced a notification, such as `messaging`. */
export const NotificationSource = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
/** A producer-defined category within its source, such as `mention`. */
export const NotificationKind = z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/);
/** Single-line text: no control characters, including line breaks. */
const Line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001f\u007f]+$/, "Use a single line of text");

export const NotificationTitle = Line(120);
export const NotificationSummary = Line(280);
/** Producer-chosen key, unique per recipient and source, that absorbs retries and repeated events. */
export const NotificationDedupKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\s\u0000-\u001f\u007f]+$/);

export const CreateNotifications = z.strictObject({
  source: NotificationSource,
  kind: NotificationKind,
  /** Current workspace member IDs. Non-members are skipped; agents and services never receive notifications. */
  recipientIds: z.array(Id.max(200)).min(1).max(100),
  title: NotificationTitle,
  summary: NotificationSummary.optional(),
  record: RecordReference,
  dedupKey: NotificationDedupKey,
});
export const CreateNotificationsResult = z.object({
  /** New rows written by this call. */
  created: z.number().int(),
  /** Recipients who already had a notification with this source and key. */
  duplicates: z.number().int(),
  /** Recipient IDs that are not current workspace members. */
  skipped: z.number().int(),
});

/** Producer-side acknowledgement when the underlying item was handled elsewhere. */
export const ResolveNotifications = z
  .strictObject({
    source: NotificationSource,
    /** Every notification from this source about these records. */
    records: z.array(RecordReference).min(1).max(500).optional(),
    /** Or exactly the notifications created with these dedup keys. */
    dedupKeys: z.array(NotificationDedupKey).min(1).max(500).optional(),
    /** Limit to these recipients; omit for every recipient. */
    recipientIds: z.array(Id.max(200)).min(1).max(100).optional(),
  })
  .refine(
    (input) => Boolean(input.records) !== Boolean(input.dedupKeys),
    "Name either records or dedupKeys",
  );
export const ResolveNotificationsResult = z.object({
  resolved: z.number().int(),
});

export const Notification = z.object({
  id: z.uuid(),
  version: z.number().int(),
  source: NotificationSource,
  kind: NotificationKind,
  title: z.string(),
  summary: z.string().nullable(),
  record: RecordReference,
  createdAt: z.iso.datetime(),
  acknowledgedAt: z.iso.datetime().nullable(),
});
export type Notification = z.infer<typeof Notification>;

export const ListNotifications = z.strictObject({
  status: z.enum(["unread", "all"]).default("unread"),
  source: NotificationSource.optional(),
  kind: NotificationKind.optional(),
  /** Include sources the member has muted. Defaults to false. */
  includeMuted: z.boolean().default(false),
  /** The last notification ID of the previous page. */
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const NotificationPage = z.object({
  rows: z.array(Notification),
  nextCursor: z.uuid().nullable(),
});

export const NotificationUnreadCount = z.object({
  /** Unread, unmuted notifications, capped at `limit`. */
  unread: z.number().int(),
  /** True when there are more than `unread`. */
  more: z.boolean(),
});

export const AcknowledgeNotification = z.strictObject({
  id: z.uuid(),
  /** Omit to acknowledge idempotently; pass to fail with CONFLICT when the row changed. */
  expectedVersion: z.number().int().min(1).optional(),
});

export const AcknowledgeAllNotifications = z.strictObject({
  /** Only this source; omit for every unmuted source. */
  source: NotificationSource.optional(),
  /**
   * The newest notification the member saw. Rows created after it stay
   * unread, so a notification that arrived during review is not lost.
   */
  through: z.uuid().optional(),
});
export const AcknowledgeAllNotificationsResult = z.object({
  acknowledged: z.number().int(),
});

/** A member's personal quiet setting. Muting hides a source from listing and counts; storage is unchanged. */
export const NotificationPreferences = z.object({
  mutedSources: z.array(NotificationSource),
  /** 0 before the member first saves a preference. */
  version: z.number().int(),
});
export const SetNotificationPreferences = z.strictObject({
  mutedSources: z.array(NotificationSource).max(50),
  expectedVersion: z.number().int().min(0),
});

/** Published by core for every notification change; carries IDs only, never titles. */
export const NotificationChangedPayload = z.object({
  ids: z.array(z.uuid()),
  recipientId: Id.nullable(),
  change: z.enum(["created", "acknowledged", "resolved"]),
});
