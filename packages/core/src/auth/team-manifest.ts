import { PLUGIN_API_VERSION, type PluginManifest } from "@owneverything/contracts";
export const teamManifest: PluginManifest = {
  name: "team",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Workspace invitations and membership administration",
  entities: ["organization"],
  permissions: ["team:manage", "team:accept"],
  publishes: [
    "team.membership.changed",
    "team.invitation.created",
    "team.invitation.revoked",
    "team.invitation.accepted",
  ],
  subscribes: [],
  actions: [
    "team.member.list",
    "team.member.update",
    "team.invitation.list",
    "team.invitation.create",
    "team.invitation.revoke",
    "team.invitation.accept",
  ],
};
