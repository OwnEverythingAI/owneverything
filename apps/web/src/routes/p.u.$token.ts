import { createFileRoute } from "@tanstack/react-router";
import { publicUnsubscribeHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/p/u/$token")({
  server: { handlers: publicUnsubscribeHandlers },
});
