import { installedEvents, installedModuleNames } from "./plugins.server.ts";
import type { InstallationOptions } from "@owneverything/host/cli";
import { events as crm } from "@owneverything/mod-crm";
import { events as automations } from "@owneverything/mod-automations";
export const installationOptions: InstallationOptions = {
  enabledModules: ["crm", ...installedModuleNames, "automations"],
  events: [...crm, ...installedEvents, ...automations],
};
