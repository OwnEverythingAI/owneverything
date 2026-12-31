import { createFileRoute } from "@tanstack/react-router";
import { uiPluginActionHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/ui-plugins/$pluginId/actions")({
  server: { handlers: uiPluginActionHandlers },
});
