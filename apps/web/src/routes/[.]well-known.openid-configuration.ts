import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { oidcDiscoveryHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/.well-known/openid-configuration")({
  server: {
    handlers: oidcDiscoveryHandlers(() => getWorkspace()),
  },
});
