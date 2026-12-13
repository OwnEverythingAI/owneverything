import type { EventDefinition } from "@owneverything/contracts";
import { events as inboxEvents } from "@owneverything/mod-inbox";
import { events as crmEvents } from "@owneverything/mod-crm";
import { events as projectsEvents } from "@owneverything/mod-projects";
import { events as agentEvents } from "@owneverything/mod-agents";
import { events as memoryEvents } from "@owneverything/mod-memory";
import { events as opsEvents } from "@owneverything/mod-ops";
import { events as githubEvents } from "@owneverything/mod-github";
import { events as calendarEvents } from "@owneverything/mod-calendar";
import { events as automationsEvents } from "@owneverything/mod-automations";
import { events as remotePluginEvents } from "@owneverything/mod-remote-plugins";
import { events as documentEvents } from "@owneverything/mod-documents";
import { events as supportEvents } from "@owneverything/mod-support";
import { events as billingEvents } from "@owneverything/mod-billing";
import { events as broadcastsEvents } from "@owneverything/mod-broadcasts";
import { events as captureEvents } from "@owneverything/mod-capture";
import { events as outboundEvents } from "@owneverything/mod-outbound";
import { events as studioEvents } from "@owneverything/mod-studio";

/** Every module's typed event list. A module with `defineEvent` events adds its `events` export here. */
export const contractEvents: readonly EventDefinition[] = [
  ...crmEvents,
  ...projectsEvents,
  ...agentEvents,
  ...memoryEvents,
  ...inboxEvents,
  ...opsEvents,
  ...githubEvents,
  ...calendarEvents,
  ...automationsEvents,
  ...remotePluginEvents,
  ...documentEvents,
  ...supportEvents,
  ...billingEvents,
  ...broadcastsEvents,
  ...captureEvents,
  ...outboundEvents,
  ...studioEvents,
];
