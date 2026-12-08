import { createFileRoute } from "@tanstack/react-router";
import { handleSlack } from "../server/slack.ts";

export const Route = createFileRoute("/api/slack/events")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) => handleSlack(request),
    },
  },
});
