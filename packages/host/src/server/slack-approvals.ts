import { z } from "zod";
import type {
  ApprovalPolicyDecisionLayer,
  ApprovalPolicyDecisionTrace,
  ApprovalStatus,
  GovernanceCategory,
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

export const SLACK_GOVERNANCE_CATEGORY_LABELS: Record<
  GovernanceCategory,
  string
> = {
  external_send: "External send",
  money_movement: "Money movement",
  compliance: "Compliance",
  destructive: "Destructive",
  spend: "Spend",
};

const SLACK_DECIDING_LAYER_LABELS: Record<ApprovalPolicyDecisionLayer, string> = {
  excluded: "Excluded",
  read_only: "Read-only",
  explicit_deny: "Explicit deny",
  disabled_identity: "Disabled identity",
  schema_drift: "Schema drift",
  emergency_pause: "Emergency pause",
  locked_floor: "Locked security floor",
  extra_check_block: "Extra check (blocked)",
  extra_check_approval: "Extra check",
  agent_ceiling: "Agent autonomy ceiling",
  external_tool_ceiling: "External tool ceiling",
  workspace_guardrail: "Workspace guardrail",
  trust_grant: "Trust grant",
  default_allow: "Default allow",
};

export interface SlackApprovalGrantSummary {
  mode?: "auto" | "veto_window" | undefined;
  vetoWindowMinutes?: number | null | undefined;
  budgetSummary?: string | undefined;
}

export interface SlackApprovalCardMetadata {
  governanceCategories?: readonly GovernanceCategory[] | undefined;
  matchedExtraCheckCount?: number | undefined;
  decidingLayer?: ApprovalPolicyDecisionLayer | undefined;
  redraftAttempt?: number | undefined;
  grantSummary?: SlackApprovalGrantSummary | undefined;
}

type CardApproval = Pick<
  WorkspaceApproval,
  "id" | "version" | "action" | "riskTier" | "agentId"
> & {
  reason?: string | null | undefined;
  redraftAttempt?: number | undefined;
  governanceCategories?: readonly GovernanceCategory[] | undefined;
  matchedExtraCheckCount?: number | undefined;
  grantSummary?: SlackApprovalGrantSummary | undefined;
  policyDecision?:
    | (Pick<ApprovalPolicyDecisionTrace, "decidingLayer"> & {
        vetoWindowMinutes?: number | null | undefined;
        governanceCategories?: readonly GovernanceCategory[] | undefined;
        matchedExtraCheckCount?: number | undefined;
        grantSummary?: SlackApprovalGrantSummary | undefined;
      })
    | null
    | undefined;
};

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

const SAFE_BUDGET_SEGMENT_PATTERNS = [
  /^\d+\s+runs\/(?:\d+h|window)$/,
  /^\d+\s+rcpt\/(?:run|\d+h|window)$/,
  /^\d+(?:\s+[A-Z]{3})?\/(?:\d+h|window)$/,
  /^max\s+\d+\/(?:day|hour|week|run|\d+h)$/i,
] as const;

function sanitizeBudgetSummary(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@") || /[<>]/.test(trimmed)) return null;
  const safeParts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter(
      (part) =>
        part.length > 0 &&
        !/\b(?:undefined|null|NaN)\b|undefinedh/i.test(part) &&
        SAFE_BUDGET_SEGMENT_PATTERNS.some((pattern) => pattern.test(part)),
    );
  if (safeParts.length === 0) return null;
  return clip(escapeSlackText(safeParts.join(", ")), 100);
}

function governanceContextLines(
  approval: CardApproval,
  metadata?: SlackApprovalCardMetadata,
): string[] {
  const lines: string[] = [];

  const categories =
    metadata?.governanceCategories ??
    approval.governanceCategories ??
    approval.policyDecision?.governanceCategories;
  if (categories && categories.length > 0) {
    const labels = [...new Set(categories)]
      .map((cat) => SLACK_GOVERNANCE_CATEGORY_LABELS[cat])
      .filter(Boolean);
    if (labels.length > 0) {
      lines.push(`Categories: ${labels.join(", ")}`);
    }
  }

  const layer =
    metadata?.decidingLayer ?? approval.policyDecision?.decidingLayer;
  const rawExtraCheckCount =
    metadata?.matchedExtraCheckCount ??
    approval.matchedExtraCheckCount ??
    approval.policyDecision?.matchedExtraCheckCount;
  const matchedExtraCheckCount =
    typeof rawExtraCheckCount === "number" &&
    Number.isFinite(rawExtraCheckCount) &&
    rawExtraCheckCount > 0
      ? Math.trunc(rawExtraCheckCount)
      : 0;
  if (layer || matchedExtraCheckCount > 0) {
    const layerLabel = layer ? SLACK_DECIDING_LAYER_LABELS[layer] : null;
    const countText =
      matchedExtraCheckCount > 0
        ? `${matchedExtraCheckCount} ${matchedExtraCheckCount === 1 ? "rule" : "rules"}`
        : null;
    if (layerLabel && countText) {
      lines.push(`Policy: ${layerLabel} (${countText})`);
    } else if (layerLabel) {
      lines.push(`Policy: ${layerLabel}`);
    } else if (countText) {
      lines.push(`Policy rules: ${countText}`);
    }
  }

  const grantSummary =
    metadata?.grantSummary ??
    approval.grantSummary ??
    approval.policyDecision?.grantSummary;
  const vetoMinutes =
    grantSummary?.vetoWindowMinutes ??
    approval.policyDecision?.vetoWindowMinutes;
  if (grantSummary) {
    const parts: string[] = [];
    if (grantSummary.mode === "veto_window") {
      parts.push(
        typeof vetoMinutes === "number" && vetoMinutes > 0
          ? `Veto window (${vetoMinutes}m)`
          : "Veto window",
      );
    } else if (grantSummary.mode === "auto") {
      parts.push("Auto-allow");
    }
    if (grantSummary.budgetSummary) {
      const safeBudget = sanitizeBudgetSummary(grantSummary.budgetSummary);
      if (safeBudget) parts.push(safeBudget);
    }
    if (parts.length > 0) {
      lines.push(`Grant: ${parts.join(" · ")}`);
    }
  }

  return lines;
}

function summaryBlocks(
  approval: CardApproval,
  heading: string,
  extraContext?: string,
  metadata?: SlackApprovalCardMetadata,
): unknown[] {
  const attempt = metadata?.redraftAttempt ?? approval.redraftAttempt ?? 0;
  const attemptPrefix =
    Number.isInteger(attempt) && attempt > 0 ? ` · Redraft #${attempt}` : "";
  const layer =
    metadata?.decidingLayer ?? approval.policyDecision?.decidingLayer;
  const closedDescription = extraContext
    ? escapeSlackText(extraContext)
    : layer
      ? `${SLACK_DECIDING_LAYER_LABELS[layer]} — details in Approvals Inbox`
      : "Policy review required — details in Approvals Inbox";
  const govLines = governanceContextLines(approval, metadata);
  const elements: Array<{ type: "mrkdwn"; text: string }> = [
    {
      type: "mrkdwn",
      text: clip(
        `Requested by ${code(approval.agentId)} · ${closedDescription}`,
        2000,
      ),
    },
  ];
  if (govLines.length > 0) {
    elements.push({
      type: "mrkdwn",
      text: clip(govLines.join(" · "), 2000),
    });
  }
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${heading}*\n${code(approval.action)} · ${RISK_LABELS[approval.riskTier]}${attemptPrefix}`,
      },
    },
    {
      type: "context",
      elements,
    },
  ];
}

/**
 * A pending or veto-window approval as a Slack message. It names the action,
 * its risk tier, who asked, and non-PII closed-set governance metadata. It
 * never includes the action's input, free-text reason, rendered previews, or
 * redraft feedback text.
 */
export function slackApprovalCard(
  approval: PendingCardApproval,
  options: {
    inboxUrl: string;
    kind?: NotificationDeliveryKind;
    metadata?: SlackApprovalCardMetadata;
  },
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
          options.metadata,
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
      ...summaryBlocks(
        approval,
        "Approval requested",
        undefined,
        options.metadata,
      ),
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
