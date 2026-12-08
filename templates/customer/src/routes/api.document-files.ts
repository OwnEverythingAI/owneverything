import { createFileRoute } from "@tanstack/react-router";
import { documentFileHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/document-files")({
  server: { handlers: documentFileHandlers },
});
