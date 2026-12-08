import { z } from "zod";
import { getWorkspace } from "@owneverything/host/server";
import { createOpsAlertHandler } from "@owneverything/mod-ops/webhook";

const Sources = z
  .array(z.strictObject({ key: z.string(), secret: z.string() }))
  .min(1);

/** Operator configuration binds each signed source to the one local workspace. No browser credentials. */
export async function handleOpsAlert(request: Request, source: string) {
  const workspace = getWorkspace();
  if (!workspace)
    return new Response("Workspace is not configured", { status: 503 });
  let handler: ReturnType<typeof createOpsAlertHandler>;
  try {
    const organizationId = process.env["OWNEVERYTHING_ORGANIZATION_ID"];
    const sources = Sources.parse(
      JSON.parse(process.env["OWNEVERYTHING_OPS_ALERT_SOURCES"] ?? ""),
    );
    handler = createOpsAlertHandler(workspace.platform.runtime, {
      sources: sources.map((s) => ({ ...s, organizationId: organizationId! })),
    });
  } catch {
    // Never echo configuration values, which include secrets.
    return new Response("Alert intake is not configured", { status: 503 });
  }
  return handler(request, source);
}
