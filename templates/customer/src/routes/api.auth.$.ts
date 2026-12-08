import { createFileRoute } from "@tanstack/react-router";
import { authHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: authHandlers },
});
