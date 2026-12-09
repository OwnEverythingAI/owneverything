import { createFileRoute } from "@tanstack/react-router";
import { homeRoute } from "@owneverything/host/web";

export const Route = createFileRoute("/")({ ...homeRoute });
