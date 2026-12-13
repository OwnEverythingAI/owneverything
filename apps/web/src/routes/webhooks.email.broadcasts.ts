import { createFileRoute } from "@tanstack/react-router";
import { handleBroadcastEmailWebhook } from "../server/broadcasts.ts";

export const Route = createFileRoute("/webhooks/email/broadcasts")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        handleBroadcastEmailWebhook(request),
    },
  },
});
