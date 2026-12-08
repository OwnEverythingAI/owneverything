import { createPlatform } from "@owneverything/host/server";
import { runMcpCli } from "@owneverything/mcp";
import { serverHost } from "../src/composition/server.ts";

// pnpm --silent mcp: optional MCP server over stdio for one agent (ADR 0016).
await runMcpCli((url) => createPlatform(url, serverHost.plugins));
