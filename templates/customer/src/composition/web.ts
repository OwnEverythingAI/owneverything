import { installedModules } from "./plugins.web.ts";
// Browser half of the composition root. Never import server code here.
import { webModule as crm } from "@owneverything/mod-crm/web";
import { webModule as automations } from "@owneverything/mod-automations/web";
import { webModule as team } from "@owneverything/host/team";
import { webModule as notifications } from "@owneverything/host/notifications";
import { webModule as audit } from "@owneverything/host/audit";
import { webModule as approvals } from "@owneverything/host/approvals";
import { webModule as catalog } from "@owneverything/host/catalog";
import { defineWebHost } from "@owneverything/host/web";

/** Home cards, navigation, and `/$module` pages, in this order. */
export const webHost = defineWebHost({
  modules: [crm, approvals, catalog, team, notifications, audit, ...installedModules, automations],
});
