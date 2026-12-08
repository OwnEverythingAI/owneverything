import { createFileRoute } from "@tanstack/react-router";
import { handleCalendarFeed } from "../server/calendar.ts";

type FeedContext = { request: Request; params: { token: string } };

export const Route = createFileRoute("/api/calendar/feeds/$token")({
  server: {
    handlers: {
      GET: ({ request, params }: FeedContext) =>
        handleCalendarFeed(request, params.token),
      // A POST gets the same 404 as every other failure.
      POST: ({ request, params }: FeedContext) =>
        handleCalendarFeed(request, params.token),
    },
  },
});
