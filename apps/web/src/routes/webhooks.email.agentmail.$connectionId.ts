import { createFileRoute } from "@tanstack/react-router";
import { handleEmailConnectionWebhook } from "../server/email-connections.ts";

export const Route = createFileRoute("/webhooks/email/agentmail/$connectionId")({
  server: {
    handlers: {
      POST: ({
        request,
        params,
      }: {
        request: Request;
        params: { connectionId: string };
      }) =>
        handleEmailConnectionWebhook(request, "agentmail", params.connectionId),
    },
  },
});
