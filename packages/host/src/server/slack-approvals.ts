import { z } from "zod";
import type {
  ApprovalStatus,
  NotificationDeliveryKind,
  WorkspaceApproval,
} from "@owneverything/contracts";

/**
 * The contract between an approval card posted to Slack and
 * `POST /api/slack/interactions` (ADR 0063). Whatever posts the card builds it
 * with `slackApprovalCard`; the endpoint reads the same action IDs and button
 * value. Nothing else about the card is trusted: the approval is looked up by
 * ID and resolved through `workspace.approval.*` with the version the card
 * was posted for.
 */
export const SLACK_APPROVAL_ACTIONS = {
  approve: "oe_approval_approve",
  reject: "oe_approval_reject",
  veto: "oe_approval_veto",
  runNow: "oe_approval_run_now",
  /** A link button to the Approvals Inbox, where input can be edited before approving. */
  open: "oe_approval_open",
} as const;

export const SLACK_APPROVAL_BLOCK_ID = "oe_approval";

const CardValue = z.strictObject({
  id: z.uuid(),
  v: z.number().int().positive(),
});

export function encodeApprovalCardValue(
  approval: Pick<WorkspaceApproval, "id" | "version">,
): string {
  return JSON.stringify({ id: approval.id, v: approval.version });
}

/** The approval a button refers to, or null when the value is not one of ours. */
export function decodeApprovalCardValue(
  value: unknown,
): { id: string; expectedVersion: number } | null {
  if (typeof value !== "string" || value.length > 200) return null;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  const parsed = CardValue.safeParse(json);
  return parsed.success
    ? { id: parsed.data.id, expectedVersion: parsed.data.v }
    : null;
}

/** Slack treats `&`, `<` and `>` as control characters in message text. */
export function escapeSlackText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const code = (text: string) =>
  `\`${escapeSlackText(text.replaceAll("`", "'"))}\``;
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const RISK_LABELS: Record<WorkspaceApproval["riskTier"], string> = {
  read: "Read",
  internal_write: "Internal write",
  external_effect: "External effect",
  admin: "Admin",
};

type CardApproval = Pick<
  WorkspaceApproval,
  "id" | "version" | "action" | "riskTier" | "agentId" | "reason"
>;

type PendingCardApproval = CardApproval & {
  status?: ApprovalStatus | undefined;
  vetoExpiresAt?: string | null | undefined;
};

export interface SlackMessage {
  /** Plain-text fallback for notifications and screen readers. */
  text: string;
  blocks: unknown[];
}

function formatSlackAutoRunTime(vetoExpiresAt: string | null | undefined): string {
  if (!vetoExpiresAt) return "the scheduled veto deadline";
  const parsed = new Date(vetoExpiresAt);
  if (Number.isNaN(parsed.getTime())) return vetoExpiresAt;
  return `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function inboxItemUrl(inboxUrl: string, approvalId: string): string {
  try {
    const url = new URL(inboxUrl);
    url.searchParams.set("id", approvalId);
    return url.toString();
  } catch {
    return `${inboxUrl}?id=${encodeURIComponent(approvalId)}`;
  }
}

function summaryBlocks(
  approval: CardApproval,
  heading: string,
  extraContext?: string,
): unknown[] {
  const reason = approval.reason?.trim();
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${heading}*\n${code(approval.action)} · ${RISK_LABELS[approval.riskTier]}`,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: clip(
            `Requested by ${code(approval.agentId)}${extraContext ? ` · ${escapeSlackText(extraContext)}` : ""}${reason ? ` · ${escapeSlackText(reason)}` : ""}`,
            2000,
          ),
        },
      ],
    },
  ];
}

/**
 * A pending or veto-window approval as a Slack message. It names the action,
 * its risk tier, who asked and why. It never includes the action's input, which
 * may hold private text; reviewers read that in the Approvals Inbox.
 */
export function slackApprovalCard(
  approval: PendingCardApproval,
  options: { inboxUrl: string; kind?: NotificationDeliveryKind },
): SlackMessage {
  const value = encodeApprovalCardValue(approval);
  const isVetoWindow =
    approval.status === "pending_veto" ||
    options.kind === "approval-veto-window";

  if (isVetoWindow) {
    const autoRunsAt = formatSlackAutoRunTime(approval.vetoExpiresAt);
    const reviewUrl = inboxItemUrl(options.inboxUrl, approval.id);
    return {
      text: `Auto-runs at ${autoRunsAt} unless cancelled: ${approval.action}`,
      blocks: [
        ...summaryBlocks(
          approval,
          `Auto-runs at ${escapeSlackText(autoRunsAt)}`,
          "Veto window open unless cancelled",
        ),
        {
          type: "actions",
          block_id: SLACK_APPROVAL_BLOCK_ID,
          elements: [
            {
              type: "button",
              action_id: SLACK_APPROVAL_ACTIONS.veto,
              style: "danger",
              text: { type: "plain_text", text: "Cancel / Veto" },
              value,
            },
            {
              type: "button",
              action_id: SLACK_APPROVAL_ACTIONS.runNow,
              style: "primary",
              text: { type: "plain_text", text: "Run Now" },
              value,
            },
            {
              type: "button",
              action_id: SLACK_APPROVAL_ACTIONS.open,
              text: { type: "plain_text", text: "Review in Inbox" },
              url: reviewUrl,
              value,
            },
          ],
        },
      ],
    };
  }

  return {
    text: `Approval requested: ${approval.action}`,
    blocks: [
      ...summaryBlocks(approval, "Approval requested"),
      {
        type: "actions",
        block_id: SLACK_APPROVAL_BLOCK_ID,
        elements: [
          {
            type: "button",
            action_id: SLACK_APPROVAL_ACTIONS.approve,
            style: "primary",
            text: { type: "plain_text", text: "Approve" },
            value,
          },
          {
            type: "button",
            action_id: SLACK_APPROVAL_ACTIONS.reject,
            style: "danger",
            text: { type: "plain_text", text: "Reject" },
            value,
          },
          {
            type: "button",
            action_id: SLACK_APPROVAL_ACTIONS.open,
            text: { type: "plain_text", text: "Review or edit" },
            url: options.inboxUrl,
            value,
          },
        ],
      },
    ],
  };
}

/** What replaces a card once its approval is resolved: the outcome and no buttons. */
export function slackResolvedApprovalCard(
  approval: CardApproval & Pick<WorkspaceApproval, "status">,
  options: {
    resolverName: string | null;
    inboxUrl: string;
    resolutionAction?: "approve" | "reject" | "veto" | "run_now";
  },
): SlackMessage {
  const outcome =
    approval.status === "vetoed"
      ? "Vetoed"
      : approval.status === "expired"
        ? "Expired"
        : approval.status === "rejected"
          ? "Rejected"
          : options.resolutionAction === "run_now"
            ? "Executed immediately"
            : "Approved";
  const by = options.resolverName ? ` by ${options.resolverName}` : "";
  return {
    text: `${outcome}${by}: ${approval.action}`,
    blocks: [
      ...summaryBlocks(approval, `${outcome}${escapeSlackText(by)}`),
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `<${options.inboxUrl}|Open the Approvals Inbox>`,
          },
        ],
      },
    ],
  };
}
