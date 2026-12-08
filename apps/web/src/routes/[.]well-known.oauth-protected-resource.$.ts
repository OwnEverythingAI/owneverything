import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpOAuthProtectedResourceHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/.well-known/oauth-protected-resource/$")({
  server: {
    handlers: mcpOAuthProtectedResourceHandlers(() => getWorkspace()),
  },
});
