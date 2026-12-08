import { createFileRoute } from "@tanstack/react-router";
import { documentFileItemHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/document-files/$id")({
  server: { handlers: documentFileItemHandlers },
});
