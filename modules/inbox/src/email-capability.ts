import { InboxSetup } from "@owneverything/contracts";
import type {
  ActionClient,
  WebEmailCapability,
} from "@owneverything/core/web";

/**
 * Inbox's use of a connected mailbox (ADR 0089): mail for the address arrives
 * in an Inbox mailbox linked to the workspace email connection. The mailbox
 * keeps no key or signing secret of its own, and stays private to the person
 * who links it until they share it (ADR 0036).
 */

async function mailboxes(actions: ActionClient) {
  return InboxSetup.parse(await actions.execute("inbox.setup.get", {}))
    .mailboxes;
}

const sameInbox = (left: string | null, right: string) =>
  left !== null && left.toLowerCase() === right.toLowerCase();

export const inboxEmailCapability: WebEmailCapability = {
  id: "inbox",
  label: "Receive replies in Inbox",
  description:
    "Mail for this address arrives in Inbox. A reply to an Outbound sequence stops it when the sequence has stop on reply turned on.",
  permission: "inbox:manage",
  defaultSelected: true,
  // Before Outbound: sending is not wired ahead of the intake that stops it.
  order: 10,
  async status(actions, mailbox) {
    const rows = await mailboxes(actions);
    const linked = rows.find(
      (row) =>
        row.emailConnectionId === mailbox.connectionId &&
        sameInbox(row.providerInboxId, mailbox.inboxId),
    );
    if (linked)
      return {
        state: "on",
        detail: linked.enabled
          ? `Mail for this address arrives in the mailbox “${linked.name}”.`
          : `The mailbox “${linked.name}” is paused. Resume it in Inbox to receive mail.`,
      };
    if (!mailbox.connectedByYou)
      return {
        state: "blocked",
        detail:
          "An Inbox mailbox is private to the person who connects it. To receive this account's mail, choose Use another key above and paste its API key yourself.",
      };
    // Linking erases a mailbox's own signing secret, so mail must have
    // somewhere to arrive first.
    if (!mailbox.webhookReady)
      return {
        state: "blocked",
        detail:
          "Set up the webhook first (Manual webhook setup, below), so mail for this address has somewhere to arrive.",
      };
    const own = rows.find(
      (row) =>
        row.canManage &&
        row.provider === mailbox.provider &&
        row.email?.toLowerCase() === mailbox.address,
    );
    return {
      state: "off",
      ...(own
        ? {
            detail: `The mailbox “${own.name}” already receives this address with its own key and webhook. Setting up moves it to this connection; afterwards you can delete its old webhook at the provider.`,
          }
        : {}),
    };
  },
  async enable(actions, mailbox) {
    const rows = await mailboxes(actions);
    if (
      rows.some(
        (row) =>
          row.emailConnectionId === mailbox.connectionId &&
          sameInbox(row.providerInboxId, mailbox.inboxId),
      )
    )
      return;
    // A mailbox this person already runs for the address is moved, not
    // duplicated: two mailboxes would each record every message.
    const own = rows.find(
      (row) =>
        row.canManage &&
        row.provider === mailbox.provider &&
        row.email?.toLowerCase() === mailbox.address,
    );
    await actions.execute(
      "inbox.mailbox.configureWebhook",
      {
        ...(own ? { id: own.id, expectedVersion: own.version } : {}),
        name: own?.name ?? mailbox.address,
        provider: mailbox.provider,
        email: mailbox.address,
        providerInboxId: mailbox.inboxId,
        emailConnectionId: mailbox.connectionId,
      },
      crypto.randomUUID(),
    );
  },
};
