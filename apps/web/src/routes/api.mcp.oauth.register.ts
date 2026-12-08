import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpOAuthRegisterHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/api/mcp/oauth/register")({
  server: {
    handlers: mcpOAuthRegisterHandlers(() => getWorkspace()),
  },
});
