import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpOAuthTokenHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/api/mcp/oauth/token")({
  server: {
    handlers: mcpOAuthTokenHandlers(() => getWorkspace()),
  },
});
