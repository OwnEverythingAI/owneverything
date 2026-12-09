import { createFileRoute } from "@tanstack/react-router";
import { inviteRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/invite")({ ...inviteRoute });
