import { createPlatform } from "@owneverything/host/server";
import { runMcpCli } from "@owneverything/mcp";
import { serverHost } from "../src/server/workspace.ts";

// pnpm --silent mcp: MCP server over stdio (ADR 0016, docs/mcp.md).
await runMcpCli((url) => createPlatform(url, serverHost.plugins));
