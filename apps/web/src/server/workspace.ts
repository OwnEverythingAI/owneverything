import { defineServerHost } from "@owneverything/host/server";
import { defaultPlugins } from "./platform.ts";

import { rolePermissions } from "./role-permissions.ts";
export { rolePermissions } from "./role-permissions.ts";

/** The server half of this composition root: plugins plus the role map they check. */
export const serverHost = defineServerHost({
  plugins: defaultPlugins,
  rolePermissions,
});
