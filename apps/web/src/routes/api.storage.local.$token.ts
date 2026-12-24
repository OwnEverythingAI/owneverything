import { createFileRoute } from "@tanstack/react-router";
import { localStorageHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/storage/local/$token")({
  server: { handlers: localStorageHandlers },
});
