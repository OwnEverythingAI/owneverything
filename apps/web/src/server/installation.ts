import { events as inbox } from "@owneverything/mod-inbox";
import type { InstallationOptions } from "@owneverything/host/cli";
import { events as crm } from "@owneverything/mod-crm";
import { events as projects } from "@owneverything/mod-projects";
import { events as agents } from "@owneverything/mod-agents";
import { events as memory } from "@owneverything/mod-memory";
import { events as ops } from "@owneverything/mod-ops";
import { events as github } from "@owneverything/mod-github";
import { events as calendar } from "@owneverything/mod-calendar";
import { events as automations } from "@owneverything/mod-automations";
import { events as remotePlugins } from "@owneverything/mod-remote-plugins";
import { events as documents } from "@owneverything/mod-documents";
import { events as support } from "@owneverything/mod-support";
import { events as billing } from "@owneverything/mod-billing";
import { events as broadcasts } from "@owneverything/mod-broadcasts";
import { events as capture } from "@owneverything/mod-capture";
import { events as outbound } from "@owneverything/mod-outbound";
import { events as studio } from "@owneverything/mod-studio";

export const installationOptions: InstallationOptions = {
  enabledModules: [
    "crm",
    "projects",
    "support",
    "documents",
    "messaging",
    "agents",
    "memory",
    "inbox",
    "ops",
    "github",
    "calendar",
    "reports",
    "automations",
    "capture",
    "outbound",
    "remote-plugins",
    "billing",
    "broadcasts",
    "studio",
    "team",
  ],
  events: [
    ...crm,
    ...projects,
    ...agents,
    ...memory,
    ...inbox,
    ...ops,
    ...github,
    ...calendar,
    ...automations,
    ...remotePlugins,
    ...documents,
    ...support,
    ...billing,
    ...broadcasts,
    ...capture,
    ...outbound,
    ...studio,
  ],
};
