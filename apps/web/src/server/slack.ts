import { getWorkspace } from "@owneverything/host/server";
import {
  createSlackCaptureHandler,
  SlackCaptureConfig,
} from "@owneverything/mod-memory/slack";

/** Operator configuration binds the signed app to one local workspace. No browser credentials. */
export async function handleSlack(request: Request) {
  const config = SlackCaptureConfig.safeParse({
    organizationId: process.env["OWNEVERYTHING_ORGANIZATION_ID"],
    teamId: process.env["OWNEVERYTHING_SLACK_TEAM_ID"],
    appId: process.env["OWNEVERYTHING_SLACK_APP_ID"],
    botUserId: process.env["OWNEVERYTHING_SLACK_BOT_USER_ID"],
    signingSecret: process.env["OWNEVERYTHING_SLACK_SIGNING_SECRET"],
  });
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
