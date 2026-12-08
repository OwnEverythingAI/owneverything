import { createFileRoute } from "@tanstack/react-router";
import { inboxGoogleCallback } from "../server/inbox.ts";

export const Route = createFileRoute("/api/inbox/google/callback")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => inboxGoogleCallback(request),
    },
  },
});
