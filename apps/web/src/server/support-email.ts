import { getWorkspace } from "@owneverything/host/server";
import { createAgentMailWebhookHandler } from "@owneverything/mod-support/agentmail";
import { readSupportEmailSettings } from "@owneverything/mod-support/email";
import {
  defaultEmailWebhookLogger,
  emitEmailWebhookLog,
} from "./webhook-log.ts";

/**
 * Inbound mail for Support (ADR 0080). The signing secret is the workspace's
 * own app setting, read per delivery, so setting it up needs no environment
 * variable and no restart. No browser credentials.
 */
export async function handleSupportAgentMail(request: Request) {
  const workspace = getWorkspace();
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  const { organizationId } = workspace.config;
  return createAgentMailWebhookHandler(workspace.platform.runtime, {
    organizationId,
    settings: () =>
      readSupportEmailSettings(workspace.platform.db, organizationId),
    log: (entry) =>
      emitEmailWebhookLog(defaultEmailWebhookLogger, {
        time: new Date().toISOString(),
        event: "webhook.email",
        route: "support",
        organizationId,
        provider: "agentmail",
        status: entry.status,
        outcome: entry.outcome,
        ...(entry.eventType ? { eventType: entry.eventType } : {}),
        ...(entry.issues?.length ? { issues: entry.issues } : {}),
      }),
  })(request);
}
