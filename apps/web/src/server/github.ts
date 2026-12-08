import { getWorkspace } from "@owneverything/host/server";
import {
  createGitHubWebhookHandler,
  GitHubWebhookConfig,
} from "@owneverything/mod-github/webhook";

/** Operator configuration binds the one webhook secret to the local workspace. No browser credentials. */
export async function handleGitHub(request: Request) {
  const workspace = getWorkspace();
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  const config = GitHubWebhookConfig.safeParse({
    organizationId: process.env["OWNEVERYTHING_ORGANIZATION_ID"],
    secret: process.env["OWNEVERYTHING_GITHUB_WEBHOOK_SECRET"],
  });
  // Never echo configuration values, which include the secret.
  if (!config.success)
    return new Response("GitHub intake is not configured", { status: 503 });
  return createGitHubWebhookHandler(workspace.platform.runtime, config.data)(request);
}
