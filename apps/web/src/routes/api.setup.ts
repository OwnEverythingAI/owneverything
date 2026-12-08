import { createFileRoute } from "@tanstack/react-router";
import { setupHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/setup")({
  server: { handlers: setupHandlers },
});
