import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { oidcUserinfoHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/api/oidc/userinfo")({
  server: {
    handlers: oidcUserinfoHandlers(() => getWorkspace()),
  },
});
