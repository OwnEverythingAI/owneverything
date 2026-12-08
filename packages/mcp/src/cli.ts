import { readAgentConfig, StartupError } from "./principal.ts";
import type { ReadOnlyPlatform } from "./server.ts";
import { startStdioServer } from "./stdio.ts";

/** A composed platform the runner can read from and close; `createPlatform` returns a superset. */
export interface ClosablePlatform extends ReadOnlyPlatform {
  close(): Promise<void>;
}

/**
 * Operator entry point for `pnpm --silent mcp` (ADR 0016). The caller
 * supplies the platform factory from its own composition, for example
 * `(url) => createPlatform(url, serverHost.plugins)`, so this package never
 * depends on the host or on modules. It never runs migrations or starts the
 * outbox worker, and it closes the platform on SIGINT, SIGTERM or when the
 * client closes stdin.
 */
export async function runMcpCli(
  createPlatform: (databaseUrl: string) => ClosablePlatform,
  env: NodeJS.ProcessEnv = process.env,
) {
  // Plugin code and database notices may log; keep it all off the MCP stream.
  console.log = console.info = console.debug = console.error;
  const url = env["DATABASE_URL"];
  if (!url)
    throw new Error("Set DATABASE_URL to an explicitly selected database");
  let config;
  try {
    config = readAgentConfig(env);
  } catch (error) {
    if (!(error instanceof StartupError)) throw error;
    console.error(`owneverything mcp: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const platform = createPlatform(url);
  let server: ReturnType<typeof startStdioServer> | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = () =>
    (closing ??= (async () => {
      try {
        await server?.close();
      } finally {
        await platform.close();
      }
    })());
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => void shutdown());
  // The client closing our stdin ends the session.
  process.stdin.once("end", () => void shutdown());
  process.stdin.once("close", () => void shutdown());
  try {
    server = startStdioServer(platform, config);
  } catch (error) {
    await shutdown();
    if (!(error instanceof StartupError)) throw error;
    console.error(`owneverything mcp: ${error.message}`);
    process.exitCode = 1;
  }
}
