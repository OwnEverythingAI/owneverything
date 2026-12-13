import { createFileRoute } from "@tanstack/react-router";
import { handleCapturePublicForm } from "../server/capture.ts";

type CaptureFormRouteContext = {
  request: Request;
  params: { slug: string };
};

export const Route = createFileRoute("/p/f/$slug")({
  server: {
    handlers: {
      GET: ({ request, params }: CaptureFormRouteContext) =>
        handleCapturePublicForm(request, params.slug),
      POST: ({ request, params }: CaptureFormRouteContext) =>
        handleCapturePublicForm(request, params.slug),
    },
  },
});
