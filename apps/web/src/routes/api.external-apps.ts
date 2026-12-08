import { createFileRoute } from "@tanstack/react-router";
import { externalAppHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/external-apps")({
  server: { handlers: externalAppHandlers },
});
