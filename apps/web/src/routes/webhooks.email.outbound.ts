import { createFileRoute } from "@tanstack/react-router";
import { handleOutboundEmailWebhook } from "../server/outbound.ts";

export const Route = createFileRoute("/webhooks/email/outbound")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        handleOutboundEmailWebhook(request),
    },
  },
});
