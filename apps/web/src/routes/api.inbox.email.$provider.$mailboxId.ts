import { createFileRoute } from "@tanstack/react-router";
import { handleInboxEmailWebhook } from "../server/inbox-email.ts";

export const Route = createFileRoute("/api/inbox/email/$provider/$mailboxId")({
  server: {
    handlers: {
      POST: ({
        request,
        params,
      }: {
        request: Request;
        params: { provider: string; mailboxId: string };
      }) =>
        handleInboxEmailWebhook(request, params.provider, params.mailboxId),
    },
  },
});
