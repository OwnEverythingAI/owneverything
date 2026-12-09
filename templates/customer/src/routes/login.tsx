import { createFileRoute } from "@tanstack/react-router";
import { loginRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/login")({ ...loginRoute });
