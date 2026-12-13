import { createFileRoute } from "@tanstack/react-router";
import { handleBillingWebhook } from "../server/billing.ts";

export const Route = createFileRoute("/api/billing/webhook")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        handleBillingWebhook(request),
    },
  },
});
