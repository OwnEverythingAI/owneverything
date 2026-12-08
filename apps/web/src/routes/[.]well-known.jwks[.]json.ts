import { createFileRoute } from "@tanstack/react-router";
import { oidcJwksHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/.well-known/jwks.json")({
  server: {
    handlers: oidcJwksHandlers(),
  },
});
