import { createFileRoute } from "@tanstack/react-router";
import { slackInteractionHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/slack/interactions")({
  server: { handlers: slackInteractionHandlers },
});
