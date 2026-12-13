import { createFileRoute } from "@tanstack/react-router";
import { handleCapturePublicConfirm } from "../server/capture.ts";

type CaptureConfirmRouteContext = {
  request: Request;
  params: { slug: string };
};

export const Route = createFileRoute("/p/f/$slug/confirm")({
  server: {
    handlers: {
      GET: ({ request, params }: CaptureConfirmRouteContext) =>
        handleCapturePublicConfirm(request, params.slug),
      POST: ({ request, params }: CaptureConfirmRouteContext) =>
        handleCapturePublicConfirm(request, params.slug),
    },
  },
});
