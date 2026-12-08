import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpOAuthAuthorizationServerHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/.well-known/oauth-authorization-server")({
  server: {
    handlers: mcpOAuthAuthorizationServerHandlers(() => getWorkspace()),
  },
});
