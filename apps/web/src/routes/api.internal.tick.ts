import { createFileRoute } from "@tanstack/react-router";
import { tickHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/internal/tick")({
  server: { handlers: tickHandlers },
});
