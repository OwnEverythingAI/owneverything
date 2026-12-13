import { getWorkspace } from "@owneverything/host/server";
import { createBroadcastUnsubscribeHandler } from "@owneverything/mod-broadcasts/unsubscribe";

/**
 * Public RFC 8058 one-click and browser confirmation unsubscribe endpoint for
 * the local workspace (ADR 0086). Fails closed with 503 when unconfigured,
 * 404 when Broadcasts is disabled, and never mutates on GET.
 */
export async function handleBroadcastUnsubscribe(
  request: Request,
  workspace = getWorkspace(),
) {
  if (!workspace) {
    return new Response("Workspace is not configured", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return createBroadcastUnsubscribeHandler(
    { runtime: workspace.platform.runtime, db: workspace.platform.db },
    { organizationId: workspace.config.organizationId },
  )(request);
}
