import { z } from "zod";
import {
  defineEvent,
  InboxAliasRoutedPayload,
  InboxMessageReceivedPayload,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
export const InboxChanged = defineEvent(
  "inbox.changed",
  z.object({ id: z.uuid(), kind: z.string(), version: z.number().int() }),
);
export const InboxMessageReceived = defineEvent(
  "inbox.message.received",
  InboxMessageReceivedPayload,
);
export const InboxAliasRouted = defineEvent(
  "inbox.alias.routed",
  InboxAliasRoutedPayload,
);
export const events = [InboxChanged, InboxMessageReceived, InboxAliasRouted];
export const manifest: PluginManifest = {
  name: "inbox",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Connected customer email, reviewed replies and linked work.",
  entities: ["customer"],
  permissions: [
    "inbox:read",
    "inbox:write",
    "inbox:send",
    "inbox:manage",
    "inbox:run",
  ],
  publishes: [
    InboxChanged.type,
    InboxMessageReceived.type,
    InboxAliasRouted.type,
  ],
  subscribes: [],
  actions: [
    "inbox.setup.get",
    "inbox.mailbox.create",
    "inbox.mailbox.configureWebhook",
    "inbox.mailbox.update",
    "inbox.mailbox.updateAliases",
    "inbox.mailbox.disconnect",
    "inbox.mailbox.sync",
    "inbox.oauth.start",
    "inbox.oauth.consume",
    "inbox.oauth.complete",
    "inbox.email.ingest",
    "inbox.thread.list",
    "inbox.thread.listForRecord",
    "inbox.thread.get",
    "inbox.thread.update",
    "inbox.thread.createTicket",
    "inbox.thread.createTask",
    "inbox.reply.save",
    "inbox.message.compose",
    "inbox.reply.approve",
    "inbox.reply.cancel",
    "inbox.reply.reconcile",
    "inbox.worker.pending",
    "inbox.worker.claim",
    "inbox.worker.authorize",
    "inbox.worker.sync",
    "inbox.worker.finish",
    "inbox.gmail.notifyPush",
  ],
};
