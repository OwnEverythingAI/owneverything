import { webModule as inbox } from "@owneverything/mod-inbox/web";
import { webModule as crm } from "@owneverything/mod-crm/web";
import { webModule as projects } from "@owneverything/mod-projects/web";
import { webModule as support } from "@owneverything/mod-support/web";
import { webModule as documents } from "@owneverything/mod-documents/web";
import { webModule as messaging } from "@owneverything/mod-messaging/web";
import { webModule as agents } from "@owneverything/mod-agents/web";
import { webModule as memory } from "@owneverything/mod-memory/web";
import { webModule as ops } from "@owneverything/mod-ops/web";
import { webModule as github } from "@owneverything/mod-github/web";
import { webModule as calendar } from "@owneverything/mod-calendar/web";
import { webModule as reports } from "@owneverything/mod-reports/web";
import { webModule as automations } from "@owneverything/mod-automations/web";
import { webModule as billing } from "@owneverything/mod-billing/web";
import { webModule as broadcasts } from "@owneverything/mod-broadcasts/web";
import { webModule as capture } from "@owneverything/mod-capture/web";
import { webModule as outbound } from "@owneverything/mod-outbound/web";
import { webModule as studio } from "@owneverything/mod-studio/web";
import { webModule as remotePlugins } from "@owneverything/mod-remote-plugins/web";
import { webModule as team } from "@owneverything/host/team";
import { webModule as notifications } from "@owneverything/host/notifications";
import { webModule as audit } from "@owneverything/host/audit";
import { webModule as approvals } from "@owneverything/host/approvals";
import { webModule as catalog } from "@owneverything/host/catalog";
import { defineWebHost } from "@owneverything/host/web";

// The composition root. Remove a module here to remove its page and navigation.
// Customer plugins use this same list and WebModule contract.
export const webHost = defineWebHost({
  modules: [
    projects,
    documents,
    memory,
    agents,
    crm,
    billing,
    broadcasts,
    support,
    messaging,
    calendar,
    inbox,
    github,
    ops,
    reports,
    automations,
    capture,
    outbound,
    studio,
    remotePlugins,
    approvals,
    catalog,
    notifications,
    audit,
    team,
  ],
});
export const enabledModules = webHost.modules;
