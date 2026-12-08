import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace, handleInboundHook } from "@owneverything/host/server";

export const Route = createFileRoute("/api/hooks/$hookToken")({
  server: {
    handlers: {
      POST: ({
        request,
        params,
      }: {
        request: Request;
        params: { hookToken: string };
      }) => handleInboundHook(request, params.hookToken, getWorkspace()),
    },
  },
});
