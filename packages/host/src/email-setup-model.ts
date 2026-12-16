import {
  appIdForPlugin,
  getAppCatalogEntry,
  type EmailConnectionView,
} from "@owneverything/contracts";
import type {
  EmailCapabilityState,
  WebEmailCapability,
  WebModule,
} from "@owneverything/core/web";

/**
 * The parts of the email setup card (ADR 0089) that are plain data: which
 * uses the installed modules offer, what the status pills say, and which
 * inboxes can be chosen. No React, so they are tested directly.
 */

export interface OfferedCapability {
  readonly capability: WebEmailCapability;
  /** The app a person turns on in the catalog to use it. */
  readonly appName: string;
  /** False when the app is installed but turned off for this workspace. */
  readonly appEnabled: boolean;
}

/**
 * Every use the composed modules offer that this person may see, in the order
 * they are set up. A use whose app is off is still listed, so the card can say
 * how to turn it on instead of hiding that it exists.
 */
export function offeredCapabilities(
  modules: readonly WebModule[],
  enabledApps: readonly string[],
  permissions: readonly string[],
  focus?: string,
): OfferedCapability[] {
  const offered: (OfferedCapability & { index: number })[] = [];
  for (const module of modules) {
    const appId = appIdForPlugin(module.manifest.name);
    const appEnabled = !appId || enabledApps.includes(appId);
    for (const capability of module.emailCapabilities ?? []) {
      // A turned-off app grants none of its permissions, so only an enabled
      // one can be judged by them.
      if (appEnabled && !permissions.includes(capability.permission)) continue;
      offered.push({
        capability,
        appName:
          (appId ? getAppCatalogEntry(appId)?.name : undefined) ?? module.title,
        appEnabled,
        index: offered.length,
      });
    }
  }
  return offered
    .sort(
      (left, right) =>
        Number(right.capability.id === focus) -
          Number(left.capability.id === focus) ||
        (left.capability.order ?? 0) - (right.capability.order ?? 0) ||
        left.index - right.index,
    )
    .map(({ index: _index, ...entry }) => entry);
}

/** The order uses are wired in: `order` alone, whatever the page focuses on. */
export function setupOrder(
  offered: readonly OfferedCapability[],
): OfferedCapability[] {
  return offered
    .map((entry, index) => ({ entry, index }))
    .sort(
      (left, right) =>
        (left.entry.capability.order ?? 0) -
          (right.entry.capability.order ?? 0) || left.index - right.index,
    )
    .map(({ entry }) => entry);
}

export interface SetupPill {
  readonly id: "provider" | "webhook" | "dns";
  readonly label: string;
  readonly tone: "success" | "warn" | "danger" | "accent" | "neutral";
  readonly title?: string;
}

/**
 * The card's status pills. Each says only what has been observed: a webhook
 * is `active` after a correctly signed delivery arrived, not when a secret
 * was saved, and DNS is `verified` only when a use's own check says so.
 */
export function setupPills(
  connection: EmailConnectionView | null,
  states: readonly (EmailCapabilityState | undefined)[],
): SetupPill[] {
  if (!connection)
    return [{ id: "provider", label: "No provider connected", tone: "neutral" }];
  const pills: SetupPill[] = [
    connection.status === "active"
      ? { id: "provider", label: "Provider connected", tone: "success" }
      : {
          id: "provider",
          label: "Provider key refused",
          tone: "danger",
          title: "The provider no longer accepts this connection's API key.",
        },
  ];
  pills.push(
    connection.webhookVerifiedAt
      ? { id: "webhook", label: "Webhook active", tone: "success" }
      : connection.hasWebhookSecret
        ? {
            id: "webhook",
            label: "Webhook registered",
            tone: "accent",
            title:
              "Registered, but no signed delivery has arrived yet. Send a test email to the mailbox.",
          }
        : { id: "webhook", label: "Webhook not set up", tone: "warn" },
  );
  const dns = states
    .flatMap((state) => state?.checks ?? [])
    .filter((check) => check.id === "dns");
  if (dns.length > 0) {
    pills.push(
      dns.some((check) => check.state === "failed")
        ? { id: "dns", label: "DNS failing", tone: "danger" }
        : dns.every((check) => check.state === "ok")
          ? { id: "dns", label: "DNS verified", tone: "success" }
          : { id: "dns", label: "DNS not verified", tone: "warn" },
    );
  }
  return pills;
}

export interface InboxOption {
  readonly inboxId: string;
  /** Null when the provider reported no address: the person types it. */
  readonly address: string | null;
  readonly label: string;
}

/** The inboxes a connection's key can see, as choices. */
export function inboxOptions(connection: EmailConnectionView): InboxOption[] {
  return (connection.discovery?.inboxes.items ?? []).map((inbox) => ({
    inboxId: inbox.inboxId,
    address: inbox.email,
    label:
      inbox.displayName && inbox.email
        ? `${inbox.email} (${inbox.displayName})`
        : (inbox.email ?? inbox.inboxId),
  }));
}

/** What the provider says about the domain of an address, when it listed it. */
export function providerDomain(connection: EmailConnectionView, address: string) {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  return (
    connection.discovery?.domains.items.find(
      (entry) => entry.domain === domain,
    ) ?? null
  );
}

/** A webhook a provider on the internet cannot reach is not worth registering. */
export function isUnreachableOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol !== "https:" ||
      url.hostname === "localhost" ||
      url.hostname.endsWith(".localhost") ||
      /^(127\.|10\.|192\.168\.|\[?::1\]?$)/.test(url.hostname)
    );
  } catch {
    return true;
  }
}
