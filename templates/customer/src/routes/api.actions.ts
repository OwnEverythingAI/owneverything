import { createFileRoute } from "@tanstack/react-router";
import { actionHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/actions")({
  server: { handlers: actionHandlers },
});
