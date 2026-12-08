import { createFileRoute } from "@tanstack/react-router";
import { handleGitHub } from "../server/github.ts";

export const Route = createFileRoute("/api/github/events")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) => handleGitHub(request),
    },
  },
});
