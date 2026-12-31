import { createFileRoute } from "@tanstack/react-router";
import { uiPluginRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/ui/$slug")({ ...uiPluginRoute });
