import { createFileRoute } from "@tanstack/react-router";
import { suppressionReconcileHandlers } from "@owneverything/host/server";

export const Route = createFileRoute("/api/internal/suppressions/reconcile")({
  server: { handlers: suppressionReconcileHandlers },
});
