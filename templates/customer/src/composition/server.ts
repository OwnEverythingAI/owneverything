import {
  installedPlugins,
  installedGrants,
  installedEvents,
} from "./plugins.server.ts";
// Server half of the composition root. The web server, CLIs, worker, and
// contract tests all read this one list, so they cannot drift apart.
import type { RolePermissions } from "@owneverything/core/auth";
import { corePlugins, defineServerHost } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { events as crmEvents } from "@owneverything/mod-crm";
import { createAutomationsPlugin } from "@owneverything/mod-automations/server";
import { dealApproval } from "../plugins/deal-approval.ts";

/** Roles map to the permissions your installed plugins check. */
export const rolePermissions: RolePermissions = {
  owner: [
    ...installedGrants.owner,
    "team:manage",
    "configuration:publish",
    "automations:read",
    "agent:manage",
    "app:manage",
    "custom-module:read",
    "custom-module:write",
    "approval:read",
    "approval:manage",
    "connection:read",
    "connection:manage",
    "customer:read",
    "customer:write",
    "person:read",
    "person:write",
    "member:read",
    "notification:read",
    "audit:read",
    "record-activity:read",
    "deal:read",
    "deal:write",
    "activity:read",
    "activity:write",
  ],
  editor: [
    ...installedGrants.editor,
    "connection:read",
    "connection:manage",
    "automations:read",
    "custom-module:read",
    "custom-module:write",
    "customer:read",
    "customer:write",
    "person:read",
    "person:write",
    "member:read",
    "notification:read",
    "record-activity:read",
    "deal:read",
    "deal:write",
    "activity:read",
    "activity:write",
  ],
  viewer: [
    ...installedGrants.viewer,
    "connection:read",
    "automations:read",
    "custom-module:read",
    "customer:read",
    "person:read",
    "member:read",
    "notification:read",
    "record-activity:read",
    "deal:read",
    "activity:read",
  ],
};

/**
 * Core plugins first, then modules, then this repository's own plugins. Order
 * is explicit. Automations (ADR 0043) react to the typed events listed here and
 * run with the responsible member's grants from the role map above.
 */
export const plugins = [
  ...corePlugins, crm, dealApproval, ...installedPlugins,
  createAutomationsPlugin({
    rolePermissions,
    events: [...crmEvents, ...installedEvents],
  }),
];

export const serverHost = defineServerHost({ plugins, rolePermissions });
