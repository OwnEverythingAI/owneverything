import { createFileRoute } from "@tanstack/react-router";
import { uiPluginFrameHandlers } from "@owneverything/host/server";

export const Route = createFileRoute(
  "/api/ui-plugins/$pluginId/revisions/$revisionId/frame",
)({
  server: { handlers: uiPluginFrameHandlers },
});
