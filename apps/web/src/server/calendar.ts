import { getWorkspace } from "@owneverything/host/server";
import { createCalendarFeedHandler } from "@owneverything/mod-calendar/feed";

let handler: ReturnType<typeof createCalendarFeedHandler> | undefined;

/**
 * Public-by-token calendar subscriptions (ADR 0050). The configured workspace
 * is bound here; the URL token is the only credential and every failure is 404.
 */
export async function handleCalendarFeed(request: Request, token: string) {
  const workspace = getWorkspace();
  const organizationId = process.env["OWNEVERYTHING_ORGANIZATION_ID"];
  if (!workspace || !organizationId)
    return new Response("Not found\n", { status: 404 });
  handler ??= createCalendarFeedHandler(workspace.platform.runtime, {
    organizationId,
  });
  return handler(request, token);
}
