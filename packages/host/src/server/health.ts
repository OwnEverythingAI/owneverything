import type { Workspace } from "./workspace.ts";

export type Health =
  | { status: "ok"; mode: "demo" }
  | {
      status: "ok" | "unavailable";
      mode: "local" | "oidc" | "both";
      database: "ok" | "unavailable";
    }
  | { status: "unavailable"; mode: "misconfigured" };

/**
 * Unauthenticated readiness probe for proxies, containers and Compose. It reports
 * only the mode and database reachability: never URLs, secrets or error text.
 */
export async function healthResponse(
  loadWorkspace: () => Workspace,
  timeoutMs = 2_000,
) {
  let workspace: Workspace;
  try {
    workspace = loadWorkspace();
  } catch {
    // Partial authentication configuration fails closed; the app logs the details.
    return reply({ status: "unavailable", mode: "misconfigured" });
  }
  if (!workspace) return reply({ status: "ok", mode: "demo" });
  const database = (await databaseReachable(workspace, timeoutMs))
    ? "ok"
    : "unavailable";
  return reply({
    status: database === "ok" ? "ok" : "unavailable",
    mode: workspace.config.mode,
    database,
  });
}

async function databaseReachable(
  workspace: NonNullable<Workspace>,
  timeoutMs: number,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      workspace.platform.db.execute("select 1").then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function reply(body: Health) {
  return Response.json(body, {
    status: body.status === "ok" ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
