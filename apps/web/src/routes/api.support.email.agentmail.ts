import { createFileRoute } from "@tanstack/react-router";
import { handleSupportAgentMail } from "../server/support-email.ts";

export const Route = createFileRoute("/api/support/email/agentmail")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        handleSupportAgentMail(request),
    },
  },
});
