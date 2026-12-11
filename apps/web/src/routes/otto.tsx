import { createFileRoute, redirect } from "@tanstack/react-router";

// The preview page moved when the mascot was renamed. Remove with the preview.
export const Route = createFileRoute("/otto")({
  beforeLoad: () => {
    throw redirect({ to: "/owen" });
  },
});
