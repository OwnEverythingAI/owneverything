import { z } from "zod";
import { EmailAddress, MessageId } from "./email.ts";
import { Actor, Id } from "./entities.ts";
import { defineEvent } from "./events.ts";

const OutboundRecordId = z.uuid();

const SingleLineSubject = z
  .string()
  .trim()
  .min(1)
  .max(998)
  .regex(/^[^\r\n]+$/, "Use a single line");

const PlainTextBody = z.string().trim().min(1).max(20000);

export const OutboundPermission = z.enum([
  "outbound:read",
  "outbound:write",
  "outbound:send",
  "outbound:manage",
  "outbound:run",
]);
export type OutboundPermission = z.infer<typeof OutboundPermission>;

export const OutboundMailboxProvider = z.enum(["agentmail", "custom"]);
export type OutboundMailboxProvider = z.infer<typeof OutboundMailboxProvider>;

export const OutboundSequenceStatus = z.enum([
  "draft",
  "active",
  "paused",
  "archived",
]);
export type OutboundSequenceStatus = z.infer<typeof OutboundSequenceStatus>;

export const OutboundApprovalMode = z.enum([
  "full_batch",
  "template_approved",
]);
export type OutboundApprovalMode = z.infer<typeof OutboundApprovalMode>;

export const OutboundEnrollmentStatus = z.enum([
  "pending_approval",
  "active",
  "paused",
  "completed",
  "halted_reply",
  "halted_suppressed",
  "halted_bounced",
  "halted_manual",
  "failed",
]);
export type OutboundEnrollmentStatus = z.infer<typeof OutboundEnrollmentStatus>;

export const OutboundDeliveryStatus = z.enum([
  "pending_approval",
  "approved_queued",
  "claimed",
  "accepted",
  "rejected",
  "uncertain",
  "blocked",
]);
export type OutboundDeliveryStatus = z.infer<typeof OutboundDeliveryStatus>;

export const OutboundDeliveryFeedbackKind = z.enum([
  "hard_bounce",
  "complaint",
]);
export type OutboundDeliveryFeedbackKind = z.infer<
  typeof OutboundDeliveryFeedbackKind
>;

export const OutboundReplyMatchKind = z.enum([
  "thread_header",
  "exact_email",
  "domain",
  "none",
]);
export type OutboundReplyMatchKind = z.infer<typeof OutboundReplyMatchKind>;

export const OutboundReplyClassification = z.enum([
  "interested",
  "meeting_request",
  "objection",
  "referral",
  "out_of_office",
  "unsubscribe_request",
  "not_interested",
  "unknown",
]);
export type OutboundReplyClassification = z.infer<
  typeof OutboundReplyClassification
>;

/* -------------------------------------------------------------------------- */
/* Mailboxes                                                                  */
/* -------------------------------------------------------------------------- */

export const RegisterOutboundMailbox = z.strictObject({
  emailSenderId: OutboundRecordId,
  inboxMailboxId: OutboundRecordId.nullable().optional(),
  label: z.string().trim().min(1).max(120),
  providerKind: OutboundMailboxProvider,
  fromAddress: EmailAddress,
  providerInboxId: z.string().trim().min(1).max(320).nullable().optional(),
  apiKey: z.string().trim().min(1).max(8000).optional(),
  /**
   * Send with the key of a workspace email connection (ADR 0089) instead of a
   * key stored on this mailbox. Not together with `apiKey`.
   */
  emailConnectionId: OutboundRecordId.optional(),
  minSpacingSeconds: z.number().int().min(10).max(86400).default(180),
  enabled: z.boolean().default(true),
});
export type RegisterOutboundMailbox = z.infer<typeof RegisterOutboundMailbox>;

export const UpdateOutboundMailbox = z.strictObject({
  id: OutboundRecordId,
  expectedVersion: z.number().int().positive(),
  inboxMailboxId: OutboundRecordId.nullable().optional(),
  label: z.string().trim().min(1).max(120).optional(),
  providerInboxId: z.string().trim().min(1).max(320).nullable().optional(),
  apiKey: z.string().trim().min(1).max(8000).nullable().optional(),
  /**
   * Link to, or with null unlink from, a workspace email connection. Linking
   * erases a key stored on the mailbox: a mailbox has one source for its key.
   */
  emailConnectionId: OutboundRecordId.nullable().optional(),
  minSpacingSeconds: z.number().int().min(10).max(86400).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateOutboundMailbox = z.infer<typeof UpdateOutboundMailbox>;

export const ListOutboundMailboxes = z.strictObject({
  enabledOnly: z.boolean().optional(),
});
export type ListOutboundMailboxes = z.infer<typeof ListOutboundMailboxes>;

export const GetOutboundMailbox = z.strictObject({
  id: OutboundRecordId,
});
export type GetOutboundMailbox = z.infer<typeof GetOutboundMailbox>;

export const OutboundMailboxView = z.strictObject({
  id: OutboundRecordId,
  emailSenderId: OutboundRecordId,
  inboxMailboxId: OutboundRecordId.nullable(),
  label: z.string(),
  providerKind: OutboundMailboxProvider,
  fromAddress: z.string(),
  domainNormalized: z.string(),
  providerInboxId: z.string().nullable(),
  hasApiKey: z.boolean(),
  /** The workspace email connection this mailbox sends with, when linked. */
  emailConnectionId: OutboundRecordId.nullable().default(null),
  credentialVersion: z.number().int().positive(),
  enabled: z.boolean(),
  minSpacingSeconds: z.number().int().positive(),
  lastSentAt: z.iso.datetime({ offset: true }).nullable(),
  nextEligibleSendAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OutboundMailboxView = z.infer<typeof OutboundMailboxView>;
export const OutboundMailbox = OutboundMailboxView;
export type OutboundMailbox = OutboundMailboxView;

/* -------------------------------------------------------------------------- */
/* Sequences & Steps                                                          */
/* -------------------------------------------------------------------------- */

export const OutboundSequenceStep = z.strictObject({
  id: OutboundRecordId,
  sequenceId: OutboundRecordId,
  stepOrder: z.number().int().min(1),
  delayDays: z.number().int().min(0).max(365),
  delayHours: z.number().int().min(0).max(23),
  subjectTemplate: SingleLineSubject,
  bodyTemplate: PlainTextBody,
  replyInThread: z.boolean(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OutboundSequenceStep = z.infer<typeof OutboundSequenceStep>;

export const UpsertOutboundSequenceStep = z.strictObject({
  sequenceId: OutboundRecordId,
  stepOrder: z.number().int().min(1).max(50),
  expectedVersion: z.number().int().positive().optional(),
  delayDays: z.number().int().min(0).max(365).default(0),
  delayHours: z.number().int().min(0).max(23).default(0),
  subjectTemplate: SingleLineSubject,
  bodyTemplate: PlainTextBody,
  replyInThread: z.boolean().default(true),
});
export type UpsertOutboundSequenceStep = z.infer<
  typeof UpsertOutboundSequenceStep
>;

export const DeleteOutboundSequenceStep = z.strictObject({
  sequenceId: OutboundRecordId,
  stepOrder: z.number().int().min(1).max(50),
});
export type DeleteOutboundSequenceStep = z.infer<
  typeof DeleteOutboundSequenceStep
>;

export const OutboundSequence = z.strictObject({
  id: OutboundRecordId,
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1000).nullable(),
  status: OutboundSequenceStatus,
  senderMailboxIds: z.array(OutboundRecordId).min(1),
  targetCrmListId: OutboundRecordId.nullable(),
  approvalMode: OutboundApprovalMode,
  templateApprovedBy: z.string().nullable(),
  templateApprovedAt: z.iso.datetime({ offset: true }).nullable(),
  templateApprovalId: OutboundRecordId.nullable(),
  templateVersion: z.number().int().positive(),
  stopOnReply: z.boolean(),
  stopOnDomainReply: z.boolean(),
  minJitterSeconds: z.number().int().min(0),
  maxJitterSeconds: z.number().int().min(0),
  sendWindowStartHour: z.number().int().min(0).max(23),
  sendWindowEndHour: z.number().int().min(1).max(24),
  sendWindowTz: z.string().min(1).max(100),
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  steps: z.array(OutboundSequenceStep).optional(),
});
export type OutboundSequence = z.infer<typeof OutboundSequence>;

export const CreateOutboundSequence = z
  .strictObject({
    name: z.string().trim().min(1).max(160),
    description: z.string().trim().max(1000).nullable().optional(),
    senderMailboxIds: z.array(OutboundRecordId).min(1).max(50),
    targetCrmListId: OutboundRecordId.nullable().optional(),
    approvalMode: OutboundApprovalMode.default("full_batch"),
    stopOnReply: z.boolean().default(true),
    stopOnDomainReply: z.boolean().default(false),
    minJitterSeconds: z.number().int().min(0).max(86400).default(30),
    maxJitterSeconds: z.number().int().min(0).max(86400).default(240),
    sendWindowStartHour: z.number().int().min(0).max(23).default(8),
    sendWindowEndHour: z.number().int().min(1).max(24).default(18),
    sendWindowTz: z.string().trim().min(1).max(100).default("UTC"),
  })
  .refine(
    (v) => v.maxJitterSeconds >= v.minJitterSeconds,
    "maxJitterSeconds must be >= minJitterSeconds",
  )
  .refine(
    (v) => v.sendWindowEndHour > v.sendWindowStartHour,
    "sendWindowEndHour must be > sendWindowStartHour",
  );
export type CreateOutboundSequence = z.infer<typeof CreateOutboundSequence>;

export const UpdateOutboundSequence = z
  .strictObject({
    id: OutboundRecordId,
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    senderMailboxIds: z.array(OutboundRecordId).min(1).max(50).optional(),
    targetCrmListId: OutboundRecordId.nullable().optional(),
    approvalMode: OutboundApprovalMode.optional(),
    stopOnReply: z.boolean().optional(),
    stopOnDomainReply: z.boolean().optional(),
    minJitterSeconds: z.number().int().min(0).max(86400).optional(),
    maxJitterSeconds: z.number().int().min(0).max(86400).optional(),
    sendWindowStartHour: z.number().int().min(0).max(23).optional(),
    sendWindowEndHour: z.number().int().min(1).max(24).optional(),
    sendWindowTz: z.string().trim().min(1).max(100).optional(),
  })
  .refine(
    (v) =>
      v.minJitterSeconds === undefined ||
      v.maxJitterSeconds === undefined ||
      v.maxJitterSeconds >= v.minJitterSeconds,
    "maxJitterSeconds must be >= minJitterSeconds",
  )
  .refine(
    (v) =>
      v.sendWindowStartHour === undefined ||
      v.sendWindowEndHour === undefined ||
      v.sendWindowEndHour > v.sendWindowStartHour,
    "sendWindowEndHour must be > sendWindowStartHour",
  );
export type UpdateOutboundSequence = z.infer<typeof UpdateOutboundSequence>;

export const SetOutboundSequenceStatus = z.strictObject({
  id: OutboundRecordId,
  expectedVersion: z.number().int().positive(),
  status: OutboundSequenceStatus,
});
export type SetOutboundSequenceStatus = z.infer<
  typeof SetOutboundSequenceStatus
>;

export const GetOutboundSequence = z.strictObject({
  id: OutboundRecordId,
});
export type GetOutboundSequence = z.infer<typeof GetOutboundSequence>;

export const ListOutboundSequences = z.strictObject({
  status: OutboundSequenceStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: OutboundRecordId.optional(),
});
export type ListOutboundSequences = z.infer<typeof ListOutboundSequences>;

export const ApproveOutboundSequenceTemplate = z.strictObject({
  id: OutboundRecordId,
  expectedVersion: z.number().int().positive(),
});
export type ApproveOutboundSequenceTemplate = z.infer<
  typeof ApproveOutboundSequenceTemplate
>;

/* -------------------------------------------------------------------------- */
/* Domain Health & Quotas                                                     */
/* -------------------------------------------------------------------------- */

export const OutboundDomainHealth = z.strictObject({
  domainNormalized: z.string(),
  dailyCap: z.number().int().positive(),
  rampStage: z.number().int().positive(),
  sentCountTotal: z.number().int().nonnegative(),
  bouncedCountTotal: z.number().int().nonnegative(),
  complainedCountTotal: z.number().int().nonnegative(),
  cbResetSentTotal: z.number().int().nonnegative(),
  cbResetBouncedTotal: z.number().int().nonnegative(),
  cbResetComplainedTotal: z.number().int().nonnegative(),
  circuitBreakerPaused: z.boolean(),
  circuitBreakerReason: z.string().nullable(),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  cbResetAt: z.iso.datetime({ offset: true }).nullable(),
  lastSentAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OutboundDomainHealth = z.infer<typeof OutboundDomainHealth>;

export const ListOutboundDomainHealth = z.strictObject({
  pausedOnly: z.boolean().optional(),
});
export type ListOutboundDomainHealth = z.infer<typeof ListOutboundDomainHealth>;

export const ResetOutboundDomainCircuitBreaker = z.strictObject({
  domainNormalized: z.string().trim().min(1).max(253),
  expectedVersion: z.number().int().positive(),
});
export type ResetOutboundDomainCircuitBreaker = z.infer<
  typeof ResetOutboundDomainCircuitBreaker
>;

/* -------------------------------------------------------------------------- */
/* Enrollments & Targeting                                                    */
/* -------------------------------------------------------------------------- */

export const OutboundEnrollmentVariables = z.record(
  z.string().min(1).max(64),
  z.string().max(1000),
);
export type OutboundEnrollmentVariables = z.infer<
  typeof OutboundEnrollmentVariables
>;

export const OutboundEnrollment = z.strictObject({
  id: OutboundRecordId,
  sequenceId: OutboundRecordId,
  crmContactId: OutboundRecordId,
  crmCompanyId: OutboundRecordId.nullable(),
  recipientEmail: z.string(),
  recipientNormalized: z.string(),
  recipientDomain: z.string(),
  assignedMailboxId: OutboundRecordId.nullable(),
  variablesJson: OutboundEnrollmentVariables,
  currentStepOrder: z.number().int().min(0),
  status: OutboundEnrollmentStatus,
  haltReason: z.string().nullable(),
  haltedAt: z.iso.datetime({ offset: true }).nullable(),
  lastSentAt: z.iso.datetime({ offset: true }).nullable(),
  nextSendAt: z.iso.datetime({ offset: true }).nullable(),
  lastApprovalId: OutboundRecordId.nullable(),
  lastThreadId: z.string().nullable(),
  lastInternetMessageId: z.string().nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OutboundEnrollment = z.infer<typeof OutboundEnrollment>;

export const EnrollFromCrmListInput = z.strictObject({
  sequenceId: OutboundRecordId,
  listId: OutboundRecordId,
  limit: z.number().int().min(1).max(1000).default(200),
});
export type EnrollFromCrmListInput = z.infer<typeof EnrollFromCrmListInput>;

export const EnrollContactsInput = z.strictObject({
  sequenceId: OutboundRecordId,
  contactIds: z.array(OutboundRecordId).min(1).max(200),
});
export type EnrollContactsInput = z.infer<typeof EnrollContactsInput>;

export const EnrollContactsResult = z.strictObject({
  sequenceId: OutboundRecordId,
  enrolledCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  enrollmentIds: z.array(OutboundRecordId),
});
export type EnrollContactsResult = z.infer<typeof EnrollContactsResult>;

export const EnrollmentActionInput = z.strictObject({
  id: OutboundRecordId,
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().max(300).optional(),
});
export type EnrollmentActionInput = z.infer<typeof EnrollmentActionInput>;

export const ListOutboundEnrollments = z.strictObject({
  sequenceId: OutboundRecordId.optional(),
  status: OutboundEnrollmentStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: OutboundRecordId.optional(),
});
export type ListOutboundEnrollments = z.infer<typeof ListOutboundEnrollments>;

export const GetOutboundEnrollment = z.strictObject({
  id: OutboundRecordId,
});
export type GetOutboundEnrollment = z.infer<typeof GetOutboundEnrollment>;

/* -------------------------------------------------------------------------- */
/* Deliveries, Batch Prepare, Approval Send & Feedback                        */
/* -------------------------------------------------------------------------- */

export const OutboundDelivery = z.strictObject({
  id: OutboundRecordId,
  sequenceId: OutboundRecordId,
  enrollmentId: OutboundRecordId,
  stepOrder: z.number().int().min(1),
  mailboxId: OutboundRecordId,
  emailSenderId: OutboundRecordId,
  dispatchId: OutboundRecordId.nullable(),
  idempotencyKey: z.string(),
  batchId: OutboundRecordId.nullable(),
  approvalId: OutboundRecordId.nullable(),
  approvalContentVersion: z.number().int().positive().nullable(),
  approvalFingerprint: z.string().nullable(),
  approvedBy: z.string().nullable(),
  fromAddress: z.string(),
  recipientNormalized: z.string(),
  renderedSubject: z.string(),
  renderedBody: z.string(),
  status: OutboundDeliveryStatus,
  blockReason: z.string().nullable(),
  errorCode: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  internetMessageId: z.string().nullable(),
  providerThreadId: z.string().nullable(),
  feedbackKind: OutboundDeliveryFeedbackKind.nullable(),
  feedbackEventId: z.string().nullable(),
  feedbackRecordedAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type OutboundDelivery = z.infer<typeof OutboundDelivery>;

export const ListOutboundDeliveries = z.strictObject({
  sequenceId: OutboundRecordId.optional(),
  enrollmentId: OutboundRecordId.optional(),
  batchId: OutboundRecordId.optional(),
  ids: z.array(OutboundRecordId).min(1).max(200).optional(),
  status: OutboundDeliveryStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  after: OutboundRecordId.optional(),
});
export type ListOutboundDeliveries = z.infer<typeof ListOutboundDeliveries>;

export const PrepareSequenceBatchInput = z.strictObject({
  sequenceId: OutboundRecordId,
  stepOrder: z.number().int().min(1).max(50).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type PrepareSequenceBatchInput = z.infer<
  typeof PrepareSequenceBatchInput
>;

export const PrepareSequenceBatchResult = z.strictObject({
  sequenceId: OutboundRecordId,
  approvalMode: OutboundApprovalMode,
  batchId: OutboundRecordId.nullable(),
  preparedCount: z.number().int().nonnegative(),
  skippedSuppressedCount: z.number().int().nonnegative(),
  deliveryIds: z.array(OutboundRecordId),
});
export type PrepareSequenceBatchResult = z.infer<
  typeof PrepareSequenceBatchResult
>;

/**
 * Plain-text-only approval-gated step send payload (`outbound.step.send`).
 * HTML is deliberately absent to enforce plain-text cold outbound hygiene.
 */
export const StepSendApprovalInput = z.strictObject({
  deliveryId: OutboundRecordId,
  enrollmentId: OutboundRecordId,
  expectedVersion: z.number().int().positive(),
  subject: SingleLineSubject,
  body: PlainTextBody,
  fromAddress: EmailAddress.optional(),
});
export type StepSendApprovalInput = z.infer<typeof StepSendApprovalInput>;

export const StepSendApprovalResult = z.strictObject({
  deliveryId: OutboundRecordId,
  enrollmentId: OutboundRecordId,
  status: OutboundDeliveryStatus,
  version: z.number().int().positive(),
});
export type StepSendApprovalResult = z.infer<typeof StepSendApprovalResult>;

export const LinkDeliveryApprovalInput = z.strictObject({
  deliveryId: OutboundRecordId,
  approvalId: OutboundRecordId,
});
export type LinkDeliveryApprovalInput = z.infer<
  typeof LinkDeliveryApprovalInput
>;

export const RecordDeliveryFeedbackInput = z.strictObject({
  deliveryId: OutboundRecordId,
  kind: OutboundDeliveryFeedbackKind,
  sourceEventId: z.string().trim().min(1).max(300).optional(),
});
export type RecordDeliveryFeedbackInput = z.infer<
  typeof RecordDeliveryFeedbackInput
>;

export const RecordDeliveryFeedbackResult = z.strictObject({
  deliveryId: OutboundRecordId,
  recorded: z.boolean(),
  duplicate: z.boolean(),
  circuitBreakerTripped: z.boolean(),
});
export type RecordDeliveryFeedbackResult = z.infer<
  typeof RecordDeliveryFeedbackResult
>;

export const IngestOutboundWebhookFeedbackInput = z
  .strictObject({
    providerMessageId: z.string().trim().min(1).max(998).optional(),
    dispatchId: OutboundRecordId.optional(),
    internetMessageId: z.string().trim().min(1).max(998).optional(),
    messageIds: z.array(z.string().trim().min(1).max(998)).min(1).max(101).optional(),
    kind: OutboundDeliveryFeedbackKind,
    sourceEventId: z.string().trim().min(1).max(300),
    /**
     * Set together by the workspace email connection webhook (ADR 0089): the
     * connection whose signature the event carried, and the provider inbox it
     * names. Feedback then applies only to a delivery that recorded both when
     * it was sent. One without the other matches nothing.
     */
    emailConnectionId: OutboundRecordId.optional(),
    providerInboxId: z.string().trim().min(1).max(320).optional(),
  })
  .refine(
    (v) =>
      Boolean(v.providerMessageId) ||
      Boolean(v.dispatchId) ||
      Boolean(v.internetMessageId) ||
      (v.messageIds?.length ?? 0) > 0,
    "Provide at least one of providerMessageId, dispatchId, internetMessageId, or messageIds",
  );
export type IngestOutboundWebhookFeedbackInput = z.infer<
  typeof IngestOutboundWebhookFeedbackInput
>;

export const IngestOutboundWebhookFeedbackResult = z.strictObject({
  matched: z.boolean(),
  deliveryId: OutboundRecordId.nullable(),
  recorded: z.boolean(),
  duplicate: z.boolean(),
  circuitBreakerTripped: z.boolean(),
});
export type IngestOutboundWebhookFeedbackResult = z.infer<
  typeof IngestOutboundWebhookFeedbackResult
>;

/* -------------------------------------------------------------------------- */
/* Reply Ingestion & Classification                                           */
/* -------------------------------------------------------------------------- */

export const OutboundReplyEvent = z.strictObject({
  id: OutboundRecordId,
  inboxMessageId: OutboundRecordId,
  enrollmentId: OutboundRecordId.nullable(),
  matchKind: OutboundReplyMatchKind,
  fromAddress: z.string().nullable(),
  fromDomain: z.string().nullable(),
  classification: OutboundReplyClassification,
  proposedApprovalId: OutboundRecordId.nullable(),
  processedAt: z.iso.datetime({ offset: true }),
});
export type OutboundReplyEvent = z.infer<typeof OutboundReplyEvent>;

export const ListOutboundReplyEvents = z.strictObject({
  enrollmentId: OutboundRecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListOutboundReplyEvents = z.infer<typeof ListOutboundReplyEvents>;

export const ReplyIngestInput = z.strictObject({
  mailboxId: OutboundRecordId,
  threadId: OutboundRecordId,
  messageId: OutboundRecordId,
  from: z.string().max(1000),
  fromAddress: EmailAddress.nullable(),
  fromDomain: z.string().max(253).nullable(),
  to: z.string().max(4000),
  subject: z.string().max(998),
  inReplyTo: MessageId.nullable(),
  references: z.array(MessageId).max(100),
  providerThreadId: z.string().max(998).nullable(),
  snippet: z.string().max(4000).optional(),
});
export type ReplyIngestInput = z.infer<typeof ReplyIngestInput>;

export const ReplyIngestResult = z.strictObject({
  replyEventId: OutboundRecordId.nullable(),
  duplicate: z.boolean(),
  matchKind: OutboundReplyMatchKind,
  haltedEnrollmentIds: z.array(OutboundRecordId),
  classification: OutboundReplyClassification,
});
export type ReplyIngestResult = z.infer<typeof ReplyIngestResult>;

export const ApplyReplyClassificationInput = z.strictObject({
  replyEventId: OutboundRecordId,
  inboxMessageId: OutboundRecordId,
  enrollmentId: OutboundRecordId.nullable(),
  classification: OutboundReplyClassification,
  summary: z.string().trim().min(1).max(500),
  suggestedFollowUp: z.string().trim().max(2000).optional(),
});
export type ApplyReplyClassificationInput = z.infer<
  typeof ApplyReplyClassificationInput
>;

export const ApplyReplyClassificationResult = z.strictObject({
  replyEventId: OutboundRecordId,
  classification: OutboundReplyClassification,
  recorded: z.literal(true),
});
export type ApplyReplyClassificationResult = z.infer<
  typeof ApplyReplyClassificationResult
>;

/* -------------------------------------------------------------------------- */
/* Domain Events                                                              */
/* -------------------------------------------------------------------------- */

export const outboundEvents = [
  defineEvent(
    "outbound.sequence.changed",
    z.strictObject({
      id: OutboundRecordId,
      status: OutboundSequenceStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "outbound.batch.prepared",
    z.strictObject({
      batchId: OutboundRecordId,
      batchLabel: z.string().min(1).max(200),
      sequenceId: OutboundRecordId,
      stepOrder: z.number().int().min(1),
      deliveryIds: z.array(OutboundRecordId).min(1),
      requesterActor: Actor,
      permissions: z.array(Id),
    }),
  ),
  defineEvent(
    "outbound.enrollment.changed",
    z.strictObject({
      id: OutboundRecordId,
      sequenceId: OutboundRecordId,
      status: OutboundEnrollmentStatus,
      currentStepOrder: z.number().int().min(0),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "outbound.enrollment.halted",
    z.strictObject({
      id: OutboundRecordId,
      sequenceId: OutboundRecordId,
      status: OutboundEnrollmentStatus,
      haltReason: z.string(),
      matchKind: OutboundReplyMatchKind,
    }),
  ),
  defineEvent(
    "outbound.delivery.changed",
    z.strictObject({
      id: OutboundRecordId,
      sequenceId: OutboundRecordId,
      enrollmentId: OutboundRecordId,
      stepOrder: z.number().int().min(1),
      status: OutboundDeliveryStatus,
    }),
  ),
  defineEvent(
    "outbound.circuit_breaker.tripped",
    z.strictObject({
      scope: z.enum(["mailbox", "domain"]),
      target: z.string(),
      bounceRate: z.number().min(0).max(1),
      complaintRate: z.number().min(0).max(1),
      reason: z.string(),
    }),
  ),
] as const;
