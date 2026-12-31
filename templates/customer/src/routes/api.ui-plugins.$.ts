import { createFileRoute } from "@tanstack/react-router";
import { uiPluginNotFoundHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/ui-plugins/$")({
  server: { handlers: uiPluginNotFoundHandlers },
});
