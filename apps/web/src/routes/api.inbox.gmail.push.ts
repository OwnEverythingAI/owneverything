import { createFileRoute } from "@tanstack/react-router";
import { handleInboxGmailPush } from "../server/inbox-gmail-push.ts";

export const Route = createFileRoute("/api/inbox/gmail/push")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) =>
        handleInboxGmailPush(request),
    },
  },
});
