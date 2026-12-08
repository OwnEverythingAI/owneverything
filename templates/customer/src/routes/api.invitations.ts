import { createFileRoute } from "@tanstack/react-router";
import { invitationHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/invitations")({
  server: { handlers: invitationHandlers },
});
