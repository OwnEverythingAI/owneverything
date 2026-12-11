import { createFileRoute } from "@tanstack/react-router";
import { owenPreviewRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/owen")({ ...owenPreviewRoute });
