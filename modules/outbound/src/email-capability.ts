import { z } from "zod";
import {
  EmailSender,
  EmailSenderPage,
  EmailTransportKind,
  OutboundMailboxView,
} from "@owneverything/contracts";
import {
  isApexDomainWithRoots,
  type ActionClient,
  type EmailCapabilityCheck,
  type WebEmailCapability,
} from "@owneverything/core/web";

/**
 * Outbound's use of a connected mailbox (ADR 0089): 1:1 sequences send from
 * it with the key of the workspace email connection. Wiring it registers the
 * core `outbound_1to1` sender when there is none, links or creates the
 * Outbound mailbox, and runs the DNS preflight. Nothing here stores a key.
 */

export const OUTBOUND_TRANSPORT = EmailTransportKind.options.find((kind) =>
  kind.endsWith(".outbound"),
)!;

export function looksLikeRootEmailDomain(address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at < 0) return false;
  const domain = address.slice(at + 1).trim();
  if (!domain || !domain.includes(".")) return false;
  return isApexDomainWithRoots(domain);
}

export async function listAllOutboundSenders(
  actions: ActionClient,
): Promise<EmailSender[]> {
  const rows: EmailSender[] = [];
  let after: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const raw = await actions.execute("workspace.email.sender.list", {
      mailLane: "outbound_1to1",
      limit: 100,
      ...(after ? { after } : {}),
    });
    const parsed = EmailSenderPage.parse(raw);
    for (const sender of parsed.rows) {
      if (sender.mailLane === "outbound_1to1") {
        rows.push(sender);
      }
    }
    if (!parsed.nextAfter) break;
    after = parsed.nextAfter;
  }
  return rows;
}

async function load(actions: ActionClient, address: string) {
  const [boxes, senders] = await Promise.all([
    actions
      .execute("outbound.mailbox.list", {})
      .then((rows) => z.array(OutboundMailboxView).parse(rows)),
    actions.permissions.includes("email:read")
      ? listAllOutboundSenders(actions)
      : Promise.resolve<EmailSender[]>([]),
  ]);
  return {
    box: boxes.find((row) => row.fromAddress.toLowerCase() === address) ?? null,
    sender:
      senders.find((row) => row.fromAddress.toLowerCase() === address) ?? null,
  };
}

/** Linked to this connection, and to this inbox of it. */
const linkedTo = (
  box: OutboundMailboxView,
  mailbox: { connectionId: string; inboxId: string },
) =>
  box.emailConnectionId === mailbox.connectionId &&
  box.providerInboxId?.toLowerCase() === mailbox.inboxId.toLowerCase();

async function verifyDns(actions: ActionClient, sender: EmailSender) {
  await actions.execute(
    "workspace.email.sender.verifyDns",
    { id: sender.id, expectedVersion: sender.version },
    crypto.randomUUID(),
  );
}

function senderChecks(
  actions: ActionClient,
  sender: EmailSender | null,
): EmailCapabilityCheck[] {
  if (!sender) return [];
  const canVerify = actions.permissions.includes("email:manage");
  const action = canVerify
    ? { label: "Verify DNS", run: () => verifyDns(actions, sender) }
    : undefined;
  const checks: EmailCapabilityCheck[] = [
    sender.dnsStatus?.ok
      ? { id: "dns", label: "DNS verified", state: "ok" }
      : sender.dnsStatus
        ? {
            id: "dns",
            label: "DNS failing",
            state: "failed",
            detail:
              sender.dnsStatus.errors.join("; ") ||
              "The SPF, DKIM, DMARC or MX records did not pass.",
            ...(action ? { action } : {}),
          }
        : {
            id: "dns",
            label: "DNS not checked",
            state: "pending",
            detail: "Sequences wait until the sending domain's DNS is verified.",
            ...(action ? { action } : {}),
          },
  ];
  if (sender.status === "paused_circuit_breaker" || sender.status === "disabled")
    checks.push({
      id: "sender",
      label:
        sender.status === "disabled" ? "Sender disabled" : "Sender paused",
      state: "failed",
      detail:
        sender.status === "disabled"
          ? "An owner disabled this sender."
          : "Bounces or complaints paused this sender. Review Domain health.",
    });
  return checks;
}

export const outboundEmailCapability: WebEmailCapability = {
  id: "outbound",
  label: "Outbound 1:1 sequences",
  description:
    "Approved sequence steps send from this address, paced and capped per day.",
  permission: "outbound:manage",
  defaultSelected: true,
  order: 20,
  async status(actions, mailbox) {
    const { box, sender } = await load(actions, mailbox.address);
    const checks = senderChecks(actions, sender);
    // Sending works without it, but nothing would stop a sequence: bounces,
    // complaints and replies all arrive on the connection's webhook.
    if (!mailbox.webhookReady)
      checks.push({
        id: "webhook",
        label: "Webhook not set up",
        state: "pending",
        detail:
          "Bounces, complaints and replies cannot reach this workspace until the webhook is set up.",
      });
    if (box && linkedTo(box, mailbox))
      return {
        state: "on",
        detail: box.enabled
          ? `Sequences can send from the mailbox “${box.label}”.`
          : `The mailbox “${box.label}” is disabled. Enable it below to send.`,
        checks,
      };
    return {
      state: "off",
      ...(box
        ? {
            detail: `The mailbox “${box.label}” sends with its own stored key today. Setting up moves it to this connection and erases that copy.`,
          }
        : {}),
      checks,
    };
  },
  async enable(actions, mailbox, { confirm }) {
    if (!actions.permissions.includes("email:manage"))
      throw new Error(
        "Registering a sender needs a workspace owner. Ask an owner to set this mailbox up.",
      );
    let { box, sender } = await load(actions, mailbox.address);
    if (!sender) {
      const domain = mailbox.address.slice(mailbox.address.lastIndexOf("@") + 1);
      const root = looksLikeRootEmailDomain(mailbox.address);
      // Cold outreach from a root domain is allowed only when the domain is
      // kept for outreach. That is a person's statement, so a person makes it.
      if (
        root &&
        !(await confirm?.({
          title: `Is ${domain} only used for outreach?`,
          message: `${domain} is a root domain. Sequences may send from a root domain only when it is a separate domain kept for outreach: not this workspace's main domain, and not one that sends receipts, sign-in links or support replies. Otherwise choose a mailbox on a subdomain.`,
          confirmLabel: "Yes, it is only for outreach",
        }))
      )
        throw new Error(
          `Sequences were not set up: ${domain} is a root domain and was not confirmed as kept for outreach.`,
        );
      sender = EmailSender.parse(
        await actions.execute(
          "workspace.email.sender.register",
          {
            senderKey: `outbound:${mailbox.address}`,
            module: "outbound",
            fromAddress: mailbox.address,
            mailLane: "outbound_1to1",
            providerKind: mailbox.provider,
            transport: OUTBOUND_TRANSPORT,
            ...(root ? { dedicatedSecondaryDomain: true } : {}),
          },
          crypto.randomUUID(),
        ),
      );
    }
    if (box) {
      if (!linkedTo(box, mailbox))
        await actions.execute(
          "outbound.mailbox.update",
          {
            id: box.id,
            expectedVersion: box.version,
            providerInboxId: mailbox.inboxId,
            emailConnectionId: mailbox.connectionId,
          },
          crypto.randomUUID(),
        );
    } else {
      box = OutboundMailboxView.parse(
        await actions.execute(
          "outbound.mailbox.register",
          {
            emailSenderId: sender.id,
            label: mailbox.address,
            providerKind: mailbox.provider,
            fromAddress: mailbox.address,
            providerInboxId: mailbox.inboxId,
            emailConnectionId: mailbox.connectionId,
          },
          crypto.randomUUID(),
        ),
      );
    }
    // The preflight is what moves a new sender from waiting to active. A
    // failing or unreachable DNS check is shown beside the capability with a
    // way to run it again; it is not a failure to wire the mailbox.
    if (!sender.dnsStatus)
      await verifyDns(actions, sender).catch(() => undefined);
  },
};
