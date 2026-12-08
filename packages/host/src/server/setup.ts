import { completeWorkspaceSetup, workspaceSetupAvailable, workspaceSetupCode } from "@owneverything/core/auth/setup";
import { AccessError } from "@owneverything/core/auth";
import { actionErrorResponse, readJson } from "./http.ts";
import type { Workspace } from "./workspace.ts";

const announcements = new WeakMap<NonNullable<Workspace>, Promise<void>>();

/** Called on first server request (including the container startup healthcheck). */
export function announceWorkspaceSetup(workspace: NonNullable<Workspace>) {
  const pending = announcements.get(workspace);
  if (pending) return pending;
  const announcement = (async () => {
    if (await workspaceSetupAvailable(workspace.platform.db, workspace.config)) {
      console.log(`First-owner setup: open ${workspace.config.baseURL}/login`);
      console.log(`Workspace setup code: ${workspaceSetupCode(workspace.config)}`);
    }
  })();
  announcements.set(workspace, announcement);
  // A temporary database failure must not suppress the next successful announcement.
  void announcement.catch(() => announcements.delete(workspace));
  return announcement;
}

export async function handleSetup(request: Request, workspace: Workspace) {
  try {
    if (!workspace)
      throw new AccessError(404, "Setup requires a configured workspace");
    if (request.headers.get("origin") !== workspace.config.baseURL)
      throw new AccessError(403, "Untrusted request origin");
    await completeWorkspaceSetup(workspace.platform.db, workspace.config, await readJson(request, 4096));
    return Response.json({ complete: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return actionErrorResponse(error);
  }
}
