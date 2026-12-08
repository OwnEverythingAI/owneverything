import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpOAuthAuthorizeHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/api/mcp/oauth/authorize")({
  server: {
    handlers: mcpOAuthAuthorizeHandlers(() => getWorkspace()),
  },
});
