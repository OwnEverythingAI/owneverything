import { createFileRoute } from "@tanstack/react-router";
import { liveEventHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/events")({
  server: { handlers: liveEventHandlers },
});
