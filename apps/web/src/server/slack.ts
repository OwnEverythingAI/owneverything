import { getWorkspace } from "@owneverything/host/server";
import {
  createSlackCaptureHandler,
  SlackCaptureConfig,
} from "@owneverything/mod-memory/slack";

/** A variable that is unset or blank is absent; a malformed one is a configuration error. */
const optional = (value: string | undefined) => value?.trim() || undefined;

/**
 * Operator configuration for `POST /api/slack/events`. Only the signing
 * secret is required: it authenticates every request. The team, app and bot
 * user IDs are optional and, when set, are enforced, the same way
 * `POST /api/slack/interactions` treats its team and app. A workspace behind
 * a control plane that verifies Slack's signature and forwards the webhook
 * re-signed with this workspace's secret is configured with the secret alone.
 */
export function slackCaptureConfig(env: NodeJS.ProcessEnv) {
  return SlackCaptureConfig.safeParse({
    organizationId: env["OWNEVERYTHING_ORGANIZATION_ID"],
    teamId: optional(env["OWNEVERYTHING_SLACK_TEAM_ID"]),
    appId: optional(env["OWNEVERYTHING_SLACK_APP_ID"]),
    botUserId: optional(env["OWNEVERYTHING_SLACK_BOT_USER_ID"]),
    signingSecret: env["OWNEVERYTHING_SLACK_SIGNING_SECRET"]?.trim(),
  });
}

/** Operator configuration binds the signed app to one local workspace. No browser credentials. */
export async function handleSlack(request: Request) {
  const config = slackCaptureConfig(process.env);
  if (!config.success)
    return new Response("Slack capture is not configured", { status: 503 });
  const workspace = getWorkspace();
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  return createSlackCaptureHandler(
    workspace.platform.runtime,
    config.data,
  )(request);
}
