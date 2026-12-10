import { z } from "zod";
import { getWorkspace } from "@owneverything/host/server";
import { storedSourceSecrets } from "@owneverything/mod-ops/server";
import { createOpsAlertHandler } from "@owneverything/mod-ops/webhook";

const Sources = z
  .array(z.strictObject({ key: z.string(), secret: z.string() }))
  .min(1);

/**
 * Alert intake for the one local workspace. A source created in Ops verifies
 * against its own stored secret (ADR 0079). `OWNEVERYTHING_OPS_ALERT_SOURCES`
 * remains for sources whose secret is operator configuration; it applies only
 * to a key that has no stored secret. No browser credentials.
 */
export async function handleOpsAlert(request: Request, source: string) {
  const workspace = getWorkspace();
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  let handler: ReturnType<typeof createOpsAlertHandler>;
  try {
    const organizationId = workspace.config.organizationId;
    const configured = process.env["OWNEVERYTHING_OPS_ALERT_SOURCES"]?.trim();
    handler = createOpsAlertHandler(workspace.platform.runtime, {
      stored: storedSourceSecrets(workspace.platform.db, organizationId),
      ...(configured
        ? {
            sources: Sources.parse(JSON.parse(configured)).map((s) => ({
              ...s,
              organizationId,
            })),
          }
        : {}),
    });
  } catch {
    // Never echo configuration values, which include secrets.
    return new Response("Alert intake is not configured", { status: 503 });
  }
  return handler(request, source);
}
