import { getWorkspace } from "@owneverything/host/server";
import { createInboxOAuthCallback } from "@owneverything/mod-inbox/oauth";
export async function inboxGoogleCallback(request: Request) {
  const workspace = getWorkspace(),
    clientId = process.env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID"],
    clientSecret = process.env["OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET"],
    encryptionKey = process.env["OWNEVERYTHING_INBOX_ENCRYPTION_KEY"];
  if (!workspace || !clientId || !clientSecret || !encryptionKey)
    return new Response("Inbox is not configured", {
      status: 503,
      headers: { "Cache-Control": "no-store" },
    });
  try {
    const principal = await workspace.principal(request.headers);
    return createInboxOAuthCallback(workspace.platform, {
      clientId,
      clientSecret,
      encryptionKey,
      callbackUrl: new URL(
        "/api/inbox/google/callback",
        workspace.config.baseURL,
      ).toString(),
    })(request, principal);
  } catch {
    return new Response(
      "Sign in to the workspace and connect your mailbox again",
      {
        status: 403,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  }
}
