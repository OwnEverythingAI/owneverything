import { getWorkspace } from "@owneverything/host/server";
import { createBillingWebhookHandler } from "@owneverything/mod-billing/webhook";

/**
 * Signed inbound payment webhook intake for the local workspace (ADR 0084).
 * Reads the billing webhook secret from `workspace_apps.encrypted_secrets` per
 * request and returns uniform 401 when disabled or unconfigured.
 */
export async function handleBillingWebhook(
  request: Request,
  workspace = getWorkspace(),
) {
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  return createBillingWebhookHandler(
    { runtime: workspace.platform.runtime, db: workspace.platform.db },
    { organizationId: workspace.config.organizationId },
  )(request);
}
