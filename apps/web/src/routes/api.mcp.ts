import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpHttpHandlers } from "@owneverything/mcp";

// Remote agents with an owner-issued credential (ADR 0039). Omit this file,
// and the @owneverything/mcp dependency, to ship no MCP endpoint. Audit lines
// go to stdout.
export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: mcpHttpHandlers(() => getWorkspace(), {
      audit: (line) => process.stdout.write(`${line}\n`),
    }),
  },
});
