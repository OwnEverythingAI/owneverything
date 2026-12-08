import { createFileRoute } from "@tanstack/react-router";
import { healthHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/health")({
  server: { handlers: healthHandlers },
});
