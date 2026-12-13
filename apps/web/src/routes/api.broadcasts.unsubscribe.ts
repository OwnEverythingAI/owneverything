import { createFileRoute } from "@tanstack/react-router";
import { handleBroadcastUnsubscribe } from "../server/broadcasts.ts";

export const Route = createFileRoute("/api/broadcasts/unsubscribe")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) =>
        handleBroadcastUnsubscribe(request),
      POST: ({ request }: { request: Request }) =>
        handleBroadcastUnsubscribe(request),
    },
  },
});
