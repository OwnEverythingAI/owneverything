import { z } from "zod";
import {
  ActionRiskTier,
  type ApprovalPolicyDecisionTrace,
  type GovernanceCategory,
} from "./approvals.ts";
import { defineEvent } from "./events.ts";
import { definePort } from "./ports.ts";

/**
 * Out-of-app delivery of alerts (ADR 0063). Core queues one delivery per
 * destination and a worker hands each to the installed `notifications.delivery`
 * adapter outside any transaction. `approval-requested` is a pending approval.
 */
export const NotificationDeliveryKind = z.enum([
  "approval-requested",
  "approval-veto-window",
]);
export type NotificationDeliveryKind = z.infer<typeof NotificationDeliveryKind>;

/**
 * - `queued`: waiting for the worker.
 * - `sending`: claimed with a lease; the provider call may be in flight.
 * - `sent`: the provider confirmed the post and returned a message ID.
 * - `failed`: the provider answered that it did not post. A rate-limited call
 *   goes back to `queued` and is tried again a bounded number of times first.
 * - `uncertain`: the call started and its outcome could not be confirmed.
 *   Never retried automatically, because the alert may have been posted.
 * - `cancelled`: stopped before the call because it no longer applied.
 */
export const NotificationDeliveryStatus = z.enum([
  "queued",
  "sending",
  "sent",
  "failed",
  "uncertain",
  "cancelled",
]);
export type NotificationDeliveryStatus = z.infer<
  typeof NotificationDeliveryStatus
>;

/** One alert for one destination. It never holds the alert's content or a credential. */
export const NotificationDelivery = z.strictObject({
  id: z.uuid(),
  kind: NotificationDeliveryKind,
  /** The connection provider the alert is sent through, for example `slack`. */
  provider: z.string(),
  /** What the alert is about, for example the approval ID. */
  subjectId: z.uuid(),
  /** The version of the subject the alert was queued for. */
  subjectVersion: z.number().int().positive(),
  /** The member the destination reaches, or null for a shared destination such as a channel. */
  recipientId: z.string().nullable(),
  /** The destination in the provider's own terms, for example a Slack channel or member ID. */
  address: z.string(),
  status: NotificationDeliveryStatus,
  version: z.number().int().positive(),
  /** Provider message ID once sent. */
  messageId: z.string().nullable(),
  /** The provider conversation the message landed in, when the provider names one. */
  conversationId: z.string().nullable(),
  /** A short reason for `failed`, `uncertain` and `cancelled`; never provider text. */
  error: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
});
export type NotificationDelivery = z.infer<typeof NotificationDelivery>;

export const ListNotificationDeliveries = z.strictObject({
  subjectId: z.uuid().optional(),
  status: NotificationDeliveryStatus.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type ListNotificationDeliveries = z.infer<
  typeof ListNotificationDeliveries
>;

export const EnqueueNotificationDeliveries = z.strictObject({
  kind: NotificationDeliveryKind,
  subjectId: z.uuid(),
});
export type EnqueueNotificationDeliveries = z.infer<
  typeof EnqueueNotificationDeliveries
>;

export const EnqueueNotificationDeliveriesResult = z.strictObject({
  queued: z.number().int().nonnegative(),
});

export const workspaceNotificationDeliveryEvents = [
  defineEvent(
    "workspace.notificationDelivery.changed",
    z.strictObject({
      id: z.uuid(),
      kind: NotificationDeliveryKind,
      subjectId: z.uuid(),
      status: NotificationDeliveryStatus,
      version: z.number().int().positive(),
    }),
  ),
] as const;

export interface NotificationDeliveryGrantSummary {
  mode?: "auto" | "veto_window" | undefined;
  vetoWindowMinutes?: number | null | undefined;
  budgetSummary?: string | undefined;
}

/** Non-PII policy metadata safe to render in out-of-app approval alerts. */
export type NotificationDeliveryPolicySummary = Pick<
  ApprovalPolicyDecisionTrace,
  | "outcome"
  | "decidingLayer"
  | "requiredApproverRole"
  | "requireFourEyes"
  | "vetoWindowMinutes"
> & {
  governanceCategories?: readonly GovernanceCategory[] | undefined;
  matchedExtraCheckCount?: number | undefined;
  grantSummary?: NotificationDeliveryGrantSummary | undefined;
};

/** A pending approval as an alert may show it. The action's input is never included. */
export interface NotificationDeliveryApproval {
  id: string;
  version: number;
  action: string;
  riskTier: ActionRiskTier;
  agentId: string;
  reason: string | null;
  status?: "pending" | "pending_veto";
  vetoExpiresAt?: string | null;
  redraftAttempt?: number | undefined;
  governanceCategories?: readonly GovernanceCategory[] | undefined;
  matchedExtraCheckCount?: number | undefined;
  grantSummary?: NotificationDeliveryGrantSummary | undefined;
  policyDecision?: NotificationDeliveryPolicySummary | null | undefined;
}

interface NotificationDeliveryRequestBase {
  organizationId: string;
  deliveryId: string;
  /**
   * Credentials resolved for the workspace-scoped sending connection immediately
   * before the call (for example an OAuth `accessToken` via `OAuthBrokerPort`
   * or a locally stored secret such as `botToken`). An adapter uses them for
   * that call only and never logs, stores or returns them.
   */
  credentials: Readonly<Record<string, string>>;
  /** The destination in the provider's own terms. */
  address: string;
  signal?: AbortSignal;
}

export type NotificationDeliveryRequest = NotificationDeliveryRequestBase & {
  kind: NotificationDeliveryKind;
  approval: NotificationDeliveryApproval;
};

/**
 * `sent` and `rejected` are both confirmed by the provider. Anything an
 * adapter cannot confirm (a lost response, a timeout, a server error, an
 * unreadable answer) it throws, and the worker records the delivery as
 * `uncertain` without retrying it.
 */
export type NotificationDeliveryResult =
  | { status: "sent"; messageId: string; conversationId?: string }
  /**
   * The provider answered that nothing was posted. `code` is a short provider
   * code. When the provider refused for a rate limit and said how long to
   * wait, `retryAfterSeconds` carries that; the worker may then try again,
   * because a rate-limited call posted nothing.
   */
  | { status: "rejected"; code: string; retryAfterSeconds?: number };

/**
 * Delivers alerts to people where they already work (ADR 0063). One adapter
 * serves one connection provider: the workspace's active workspace-scoped
 * connection for `provider` holds the sending credential, and each member's
 * own member-scoped connection for the same provider names their account.
 * Core chooses the destinations and owns the queue; the adapter only posts.
 */
export interface NotificationDeliveryAdapter {
  /** Connection provider key, for example `slack`. */
  readonly provider: string;
  /**
   * The workspace roles whose members may resolve approvals under the
   * installation's role map. Only they are sent approval alerts directly.
   * The composition root derives it; viewers are never included.
   */
  readonly approverRoles: readonly ("owner" | "editor")[];
  deliver(
    request: NotificationDeliveryRequest,
  ): Promise<NotificationDeliveryResult>;
}

export const NotificationDeliveryPort =
  definePort<NotificationDeliveryAdapter>(
    "notifications.delivery",
    "experimental",
  );
