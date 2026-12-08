import { createFileRoute } from "@tanstack/react-router";
import { handleOpsAlert } from "../server/ops.ts";

export const Route = createFileRoute("/api/ops/alerts/$source")({
  server: {
    handlers: {
      POST: ({
        request,
        params,
      }: {
        request: Request;
        params: { source: string };
      }) => handleOpsAlert(request, params.source),
    },
  },
});
