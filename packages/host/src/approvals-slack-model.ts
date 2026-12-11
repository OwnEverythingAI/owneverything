import type { WorkspaceConnectionView } from "@owneverything/contracts";

/**
 * What the "Approve from Slack" settings send to the server (ADR 0063). Kept
 * apart from the view so the exact shapes are tested without a browser:
 *
 * - the workspace's Slack connection: either an OAuth-backed connection
 *   resolved through `OAuthBrokerPort`, or a manually configured workspace-scoped
 *   `slack` connection whose sealed `botToken` posts approval cards (for example
 *   to a shared approval channel on self-hosted deployments).
 * - updating the shared `approvalChannelId` metadata on either connection type.
 */
export const SLACK_TEAM_ID = /^T[A-Z0-9]{2,30}$/;
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;
export const SLACK_BOT_TOKEN = /^(?:xoxb-|xoxe\.xoxb-)[A-Za-z0-9-]{10,250}$/;

type Built = { input: Record<string, unknown> } | { error: string };

const TEAM_ERROR =
  "Enter the Slack workspace ID. It starts with T, for example T0123456789.";
const CHANNEL_ERROR =
  "Enter a Slack channel ID, which starts with C or G, or leave the channel empty.";

export function workspaceAppInput(fields: {
  teamId: string;
  botToken: string;
  channelId: string;
}): Built {
  const teamId = fields.teamId.trim();
  const botToken = fields.botToken.trim();
  const channelId = fields.channelId.trim();
  if (!SLACK_TEAM_ID.test(teamId)) return { error: TEAM_ERROR };
  if (!SLACK_BOT_TOKEN.test(botToken))
    return {
      error: "Enter the app's Bot User OAuth Token. It starts with xoxb-.",
    };
  if (channelId && !SLACK_CHANNEL_ID.test(channelId))
    return { error: CHANNEL_ERROR };
  return {
    input: {
      domain: "chat",
      provider: "slack",
      label: "Slack app",
      kind: "custom",
      scope: "workspace",
      metadata: { teamId, ...(channelId ? { approvalChannelId: channelId } : {}) },
      secrets: { botToken },
    },
  };
}

/** Update or clear the shared approval channel on an existing Slack connection. */
export function approvalChannelUpdateInput(
  connection: Pick<WorkspaceConnectionView, "id" | "version">,
  channelId: string,
): Built {
  const trimmed = channelId.trim();
  if (trimmed && !SLACK_CHANNEL_ID.test(trimmed)) return { error: CHANNEL_ERROR };
  return {
    input: {
      id: connection.id,
      expectedVersion: connection.version,
      metadata: { approvalChannelId: trimmed || null },
    },
  };
}

function isOAuthSlackApp(row: WorkspaceConnectionView): boolean {
  return (
    row.provider === "slack" &&
    row.status === "active" &&
    row.scope === "workspace" &&
    row.kind === "oauth2" &&
    (Boolean(row.brokerConnectionId) || row.secretKeys.includes("accessToken"))
  );
}

function isManualSlackApp(row: WorkspaceConnectionView): boolean {
  return (
    row.provider === "slack" &&
    row.status === "active" &&
    row.scope === "workspace" &&
    row.secretKeys.includes("botToken")
  );
}

/**
 * The workspace's active Slack connection that can post approval cards:
 * prefers an OAuth-backed connection (`OAuthBrokerPort`), falling back to a
 * manually configured local `botToken` connection.
 */
export function slackApp(
  rows: readonly WorkspaceConnectionView[],
): WorkspaceConnectionView | null {
  return rows.find(isOAuthSlackApp) ?? rows.find(isManualSlackApp) ?? null;
}

/** Active member-scoped Slack account links visible to the current member. */
export function memberSlackLinks(
  rows: readonly WorkspaceConnectionView[],
): WorkspaceConnectionView[] {
  return rows.filter(
    (row) =>
      row.provider === "slack" &&
      row.status === "active" &&
      row.scope === "member" &&
      Boolean(row.externalAccountId) &&
      Boolean(metadataText(row, "teamId")),
  );
}

export const metadataText = (
  connection: WorkspaceConnectionView,
  key: string,
): string | null => {
  const value = connection.metadata[key];
  return typeof value === "string" && value ? value : null;
};

/**
 * One retry key per distinct submission: a second try after a lost response
 * replays the first result instead of creating a second connection.
 */
export function retryKeyFor(
  current: { signature: string; key: string } | null,
  signature: string,
  createKey: () => string = () => crypto.randomUUID(),
): { signature: string; key: string } {
  return current && current.signature === signature
    ? current
    : { signature, key: createKey() };
}
