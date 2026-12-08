import { useMemo } from "react";
import type { ActionClient } from "@owneverything/core/web";
import { executeAction } from "./action-client.ts";
import { useHostContext } from "./context.ts";

/** Route revalidation must not invalidate module data when permissions are unchanged. */
export function useActionClient(): ActionClient | undefined {
  const { workspace } = useHostContext();
  const permissions = JSON.stringify(workspace.permissions);
  return useMemo(
    () =>
      workspace.mode === "demo"
        ? undefined
        : {
            permissions: JSON.parse(permissions) as string[],
            execute: executeAction,
          },
    [workspace.mode, permissions],
  );
}
