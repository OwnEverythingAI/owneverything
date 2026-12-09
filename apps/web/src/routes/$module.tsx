import { createFileRoute } from "@tanstack/react-router";
import { moduleRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/$module")({ ...moduleRoute });
