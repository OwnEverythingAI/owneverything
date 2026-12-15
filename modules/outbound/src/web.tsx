import "./outbound.css";
import { ChatCircleText } from "@phosphor-icons/react/ChatCircleText";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Envelope } from "@phosphor-icons/react/Envelope";
import { ListBullets } from "@phosphor-icons/react/ListBullets";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { Pause } from "@phosphor-icons/react/Pause";
import { Play } from "@phosphor-icons/react/Play";
import { Plus } from "@phosphor-icons/react/Plus";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { StopCircle } from "@phosphor-icons/react/StopCircle";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  EmailSender,
  EmailSenderPage,
  EmailTransportKind,
  OutboundDelivery,
  OutboundDomainHealth,
  OutboundEnrollment,
  OutboundMailboxView,
  OutboundReplyEvent,
  OutboundSequence,
  type OutboundSequenceStep,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  isApexDomainWithRoots,
  isUnavailable,
  type ActionClient,
  type ModulePageProps,
  type RecordPageProps,
  type WebModule,
  type WebRecordContribution,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";

type ViewKey =
  | "sequences"
  | "mailboxes"
  | "enrollments"
  | "deliveries"
  | "health"
  | "replies";

const OutboundView = z.object({
  view: z
    .enum([
      "sequences",
      "mailboxes",
      "enrollments",
      "deliveries",
      "health",
      "replies",
    ])
    .catch("sequences"),
});

const VIEW_META: Record<
  ViewKey,
  {
    label: string;
    title: string;
    icon: typeof PaperPlaneTilt;
    description: string;
  }
> = {
  sequences: {
    label: "Sequences",
    title: "Outbound sequences",
    icon: PaperPlaneTilt,
    description:
      "Linear plain-text sequences with mailbox pool pacing and approval gates.",
  },
  mailboxes: {
    label: "Mailboxes",
    title: "Sender mailboxes",
    icon: Envelope,
    description:
      "1:1 outbound sender pool with persisted spacing floors and pacing state.",
  },
  enrollments: {
    label: "Enrollments",
    title: "Enrollments",
    icon: ListBullets,
    description:
      "Contact enrollments, sticky mailbox assignments, and reply/bounce halt states.",
  },
  deliveries: {
    label: "Deliveries",
    title: "Outbound deliveries",
    icon: PaperPlaneTilt,
    description:
      "Per-recipient step deliveries, statuses, and manual bounce/complaint recording.",
  },
  health: {
    label: "Domain health",
    title: "Domain health & ramp-up",
    icon: ShieldCheck,
    description:
      "Daily domain ramp caps (10 → 20 → 35 → 50) and bounce/complaint circuit breakers.",
  },
  replies: {
    label: "Reply logs",
    title: "Reply stop logs",
    icon: ChatCircleText,
    description:
      "Inbound replies matched against active enrollments and classified for review.",
  },
};

function OutboundPage(props: ModulePageProps) {
  if (!props.actions) {
    return (
      <section className="module-page" aria-labelledby="outbound-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="outbound-title">Outbound</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <PaperPlaneTilt size={20} aria-hidden="true" />
            <h2>Sign in to manage outbound sequences</h2>
            <p>This preview contains no sequence, mailbox, or delivery data.</p>
          </div>
        </div>
      </section>
    );
  }
  return <LiveOutbound {...props} actions={props.actions} />;
}

interface MailboxDraft {
  label: string;
  providerKind: "agentmail" | "custom";
  fromAddress: string;
  providerInboxId: string;
  apiKey: string;
  minSpacingSeconds: string;
  enabled: boolean;
}

async function listAllOutboundSenders(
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

function LiveOutbound({
  actions,
  viewState,
  navigation,
  records,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<Record<string, unknown>>({});
  const [sequences, setSequences] = useState<OutboundSequence[] | null>(null);
  const [mailboxes, setMailboxes] = useState<OutboundMailboxView[]>([]);
  const [outboundSenders, setOutboundSenders] = useState<EmailSender[]>([]);
  const [sendersLoading, setSendersLoading] = useState(false);
  const [verifyingSenderId, setVerifyingSenderId] = useState<string | null>(
    null,
  );
  const [enrollments, setEnrollments] = useState<OutboundEnrollment[]>([]);
  const [deliveries, setDeliveries] = useState<OutboundDelivery[]>([]);
  const [domainHealth, setDomainHealth] = useState<OutboundDomainHealth[]>([]);
  const [replies, setReplies] = useState<OutboundReplyEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);

  const [seqModal, setSeqModal] = useState<{
    sequence: OutboundSequence | null;
    opened: number;
  }>({ sequence: null, opened: 0 });
  const [stepModal, setStepModal] = useState<{
    sequence: OutboundSequence | null;
    step: OutboundSequenceStep | null;
    opened: number;
  }>({ sequence: null, step: null, opened: 0 });
  const [mailboxModal, setMailboxModal] = useState<{
    mailbox: OutboundMailboxView | null;
    initialSenderId: string | null;
    draft: MailboxDraft | null;
    opened: number;
  }>({ mailbox: null, initialSenderId: null, draft: null, opened: 0 });
  const [senderModal, setSenderModal] = useState<{
    opened: number;
    returnToMailbox: boolean;
    savedMailboxDraft: MailboxDraft | null;
  }>({ opened: 0, returnToMailbox: false, savedMailboxDraft: null });

  const seqDialogRef = useRef<HTMLDialogElement>(null);
  const stepDialogRef = useRef<HTMLDialogElement>(null);
  const mailboxDialogRef = useRef<HTMLDialogElement>(null);
  const senderDialogRef = useRef<HTMLDialogElement>(null);

  const canWrite = actions.permissions.includes("outbound:write");
  const canSend = actions.permissions.includes("outbound:send");
  const canManage = actions.permissions.includes("outbound:manage");
  const canReadSenders = actions.permissions.includes("email:read");
  const canManageSenders = actions.permissions.includes("email:manage");

  const parsedView = OutboundView.parse(viewState?.value ?? localView);
  const view = parsedView.view;
  const meta = VIEW_META[view];

  function selectView(next: ViewKey) {
    const state = next === "sequences" ? {} : { view: next };
    setLocalView(state);
    viewState?.replace(state);
    navigation?.close();
  }

  useEffect(() => {
    if (!canReadSenders) {
      setOutboundSenders([]);
      setSendersLoading(false);
    }
  }, [canReadSenders]);

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    setBusy(true);
    if (view === "mailboxes" && canReadSenders) {
      setSendersLoading(true);
    }
    const load = async () => {
      try {
        if (view === "sequences") {
          const [seqRes, boxRes] = await Promise.all([
            actions.execute("outbound.sequence.list", { limit: 100 }),
            actions.execute("outbound.mailbox.list", {}),
          ]);
          if (!cancelled) {
            setSequences(z.array(OutboundSequence).parse(seqRes));
            setMailboxes(z.array(OutboundMailboxView).parse(boxRes));
          }
        } else if (view === "mailboxes") {
          const [boxRes, sendersRes] = await Promise.all([
            actions.execute("outbound.mailbox.list", {}),
            canReadSenders
              ? listAllOutboundSenders(actions)
              : Promise.resolve<EmailSender[]>([]),
          ]);
          if (!cancelled) {
            setMailboxes(z.array(OutboundMailboxView).parse(boxRes));
            setOutboundSenders(sendersRes);
          }
        } else if (view === "enrollments") {
          const res = await actions.execute("outbound.enrollment.list", {
            limit: 100,
          });
          if (!cancelled) setEnrollments(z.array(OutboundEnrollment).parse(res));
        } else if (view === "deliveries") {
          const res = await actions.execute("outbound.delivery.list", {
            limit: 100,
          });
          if (!cancelled) setDeliveries(z.array(OutboundDelivery).parse(res));
        } else if (view === "health") {
          const res = await actions.execute("outbound.domainHealth.list", {});
          if (!cancelled) {
            setDomainHealth(z.array(OutboundDomainHealth).parse(res));
          }
        } else {
          const res = await actions.execute("outbound.reply.list", {
            limit: 100,
          });
          if (!cancelled) setReplies(z.array(OutboundReplyEvent).parse(res));
        }
      } catch (err) {
        if (!cancelled) setLoadError(errorText(err));
      } finally {
        if (!cancelled) {
          setBusy(false);
          if (view === "mailboxes") setSendersLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [actions, view, revision, records?.revision, canReadSenders]);

  function openSequenceDialog(sequence: OutboundSequence | null) {
    setSeqModal((prev) => ({ sequence, opened: prev.opened + 1 }));
    seqDialogRef.current?.showModal();
  }

  function openStepDialog(
    sequence: OutboundSequence,
    step: OutboundSequenceStep | null,
  ) {
    setStepModal((prev) => ({ sequence, step, opened: prev.opened + 1 }));
    stepDialogRef.current?.showModal();
  }

  function openMailboxDialog(
    mailbox: OutboundMailboxView | null,
    options?: {
      initialSenderId?: string | null;
      draft?: MailboxDraft | null;
    },
  ) {
    setMailboxModal((prev) => ({
      mailbox,
      initialSenderId: options?.initialSenderId ?? null,
      draft: options?.draft ?? null,
      opened: prev.opened + 1,
    }));
    mailboxDialogRef.current?.showModal();
  }

  function openSenderDialog(
    returnToMailbox = false,
    savedMailboxDraft: MailboxDraft | null = null,
  ) {
    setSenderModal((prev) => ({
      opened: prev.opened + 1,
      returnToMailbox,
      savedMailboxDraft,
    }));
    senderDialogRef.current?.showModal();
  }

  async function verifySenderDns(sender: EmailSender) {
    if (verifyingSenderId) return;
    setActionError("");
    setNotice("");
    setVerifyingSenderId(sender.id);
    try {
      const updated = EmailSender.parse(
        await actions.execute(
          "workspace.email.sender.verifyDns",
          { id: sender.id, expectedVersion: sender.version },
          crypto.randomUUID(),
        ),
      );
      if (updated.dnsStatus?.ok) {
        setNotice(
          `DNS verified for ${updated.fromAddress}; sender is now ${updated.status}.`,
        );
      } else {
        const failed =
          updated.dnsStatus?.errors.join("; ") || "DNS checks failed";
        setActionError(
          `DNS preflight failed for ${updated.fromAddress}: ${failed}`,
        );
      }
      setRevision((r) => r + 1);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setVerifyingSenderId(null);
    }
  }

  async function runAction(
    name: string,
    input: unknown,
    successMessage: string,
  ) {
    setActionError("");
    setNotice("");
    try {
      await actions.execute(name, input, crypto.randomUUID());
      setNotice(successMessage);
      setRevision((r) => r + 1);
    } catch (err) {
      setActionError(errorText(err));
    }
  }

  const nav = (
    <nav aria-label="Outbound views">
      <div className="side-nav-group">
        <p className="side-nav-label">Outbound</p>
        {(
          [
            "sequences",
            "mailboxes",
            "enrollments",
            "deliveries",
            "health",
            "replies",
          ] as const
        ).map((key) => {
          const item = VIEW_META[key];
          const Icon = item.icon;
          return (
            <button
              key={key}
              type="button"
              className="side-nav-item"
              aria-current={view === key ? "page" : undefined}
              onClick={() => selectView(key)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );

  return (
    <section
      className="module-page outbound-page"
      aria-labelledby="outbound-title"
    >
      {navigation ? navigation.render(nav) : nav}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="outbound-title">{meta.title}</h1>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={busy}
            onClick={() => busy || setRevision((r) => r + 1)}
          >
            Refresh
          </button>
          {view === "sequences" && canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => openSequenceDialog(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New sequence
            </button>
          )}
          {view === "mailboxes" && canManageSenders && (
            <button
              type="button"
              className="quiet"
              onClick={() => openSenderDialog(false)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              Register email sender
            </button>
          )}
          {view === "mailboxes" && canManage && (
            <button
              type="button"
              className="primary"
              onClick={() => openMailboxDialog(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              Register mailbox
            </button>
          )}
        </div>
      </header>
      <p className="view-description">{meta.description}</p>
      {loadError && (
        <p className="notice danger" role="alert">
          {loadError}
        </p>
      )}
      {actionError && (
        <p className="notice danger" role="alert">
          {actionError}
        </p>
      )}
      {notice && (
        <p className="notice success" role="status">
          {notice}
        </p>
      )}

      <div className="view-body" aria-busy={busy}>
        {view === "sequences" && sequences && (
          <>
            {sequences.length === 0 ? (
              <div className="empty-state">
                <PaperPlaneTilt size={20} aria-hidden="true" />
                <h2>No outbound sequences yet</h2>
                <p>
                  Register a sender mailbox first, then create a plain-text
                  1:1 sequence.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Sequence</th>
                    <th>Status</th>
                    <th>Approval mode</th>
                    <th>Mailboxes</th>
                    <th>Send window</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {sequences.map((seq) => (
                    <tr key={seq.id}>
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() =>
                            records?.open({
                              module: "outbound",
                              type: "sequence",
                              id: seq.id,
                            })
                          }
                        >
                          {seq.name}
                        </button>
                      </td>
                      <td>
                        <span
                          className={`badge${seq.status === "active" ? " success" : ""}`}
                        >
                          {seq.status}
                        </span>
                      </td>
                      <td>
                        {seq.approvalMode === "template_approved"
                          ? seq.templateApprovedBy
                            ? "Template approved"
                            : "Template pending"
                          : "Full batch"}
                      </td>
                      <td>{seq.senderMailboxIds.length}</td>
                      <td>
                        {seq.sendWindowStartHour}:00–{seq.sendWindowEndHour}:00{" "}
                        {seq.sendWindowTz}
                      </td>
                      <td className="toolbar-actions">
                        {canWrite && (
                          <>
                            <button
                              type="button"
                              className="quiet"
                              onClick={() => openSequenceDialog(seq)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                openStepDialog(seq, {
                                  id: crypto.randomUUID(),
                                  sequenceId: seq.id,
                                  stepOrder: (seq.steps?.length ?? 0) + 1,
                                  delayDays: seq.steps?.length ? 2 : 0,
                                  delayHours: 0,
                                  subjectTemplate: "",
                                  bodyTemplate: "",
                                  replyInThread: true,
                                  version: 1,
                                  createdAt: new Date().toISOString(),
                                  updatedAt: new Date().toISOString(),
                                })
                              }
                            >
                              Add step
                            </button>
                            {seq.status !== "active" ? (
                              <button
                                type="button"
                                className="quiet"
                                onClick={() =>
                                  void runAction(
                                    "outbound.sequence.setStatus",
                                    {
                                      id: seq.id,
                                      expectedVersion: seq.version,
                                      status: "active",
                                    },
                                    `Activated "${seq.name}"`,
                                  )
                                }
                              >
                                <Play size={14} aria-hidden="true" />
                                Activate
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="quiet"
                                onClick={() =>
                                  void runAction(
                                    "outbound.sequence.setStatus",
                                    {
                                      id: seq.id,
                                      expectedVersion: seq.version,
                                      status: "paused",
                                    },
                                    `Paused "${seq.name}"`,
                                  )
                                }
                              >
                                <Pause size={14} aria-hidden="true" />
                                Pause
                              </button>
                            )}
                          </>
                        )}
                        {canManage &&
                          seq.approvalMode === "template_approved" &&
                          !seq.templateApprovedBy && (
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                void runAction(
                                  "outbound.sequence.approveTemplate",
                                  { id: seq.id, expectedVersion: seq.version },
                                  `Approved template for "${seq.name}"`,
                                )
                              }
                            >
                              <CheckCircle size={14} aria-hidden="true" />
                              Approve template
                            </button>
                          )}
                        {canSend && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() =>
                              void runAction(
                                "outbound.sequence.prepareBatch",
                                { sequenceId: seq.id, limit: 50 },
                                `Prepared batch for "${seq.name}"`,
                              )
                            }
                          >
                            Prepare batch
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "mailboxes" && (
          <div className="outbound-mailboxes-stack">
            {mailboxes.length === 0 && !busy ? (
              <div className="empty-state">
                <Envelope size={20} aria-hidden="true" />
                <h2>No outbound mailboxes registered</h2>
                <p>
                  Link an <code>outbound_1to1</code> email sender to populate
                  sequence send pools.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>From address</th>
                    <th>Provider</th>
                    <th>Spacing</th>
                    <th>Status</th>
                    <th>Next eligible</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {mailboxes.map((box) => (
                    <tr key={box.id}>
                      <td>{box.label}</td>
                      <td className="outbound-mono">{box.fromAddress}</td>
                      <td>{box.providerKind}</td>
                      <td>{box.minSpacingSeconds}s</td>
                      <td>
                        <span
                          className={`badge${box.enabled ? " success" : ""}`}
                        >
                          {box.enabled ? "Enabled" : "Disabled"}
                        </span>
                      </td>
                      <td>
                        {box.nextEligibleSendAt ? (
                          <time dateTime={box.nextEligibleSendAt}>
                            {formatDateTime(box.nextEligibleSendAt)}
                          </time>
                        ) : (
                          "Ready"
                        )}
                      </td>
                      <td>
                        {canManage && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => openMailboxDialog(box)}
                          >
                            Edit
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {canReadSenders && (
              <section
                className="module-section outbound-settings-card"
                aria-labelledby="outbound-senders-title"
              >
                <div className="module-section-heading">
                  <div>
                    <h2 id="outbound-senders-title">
                      Outbound email senders (1:1)
                    </h2>
                    <p>
                      Register and verify <code>outbound_1to1</code> senders
                      before linking them to sequence mailboxes. Supports
                      dedicated subdomains or dedicated secondary outreach root
                      domains.
                    </p>
                  </div>
                </div>
                {outboundSenders.length === 0 && !busy ? (
                  <p className="notice">
                    No <code>outbound_1to1</code> email senders registered yet.{" "}
                    {canManageSenders ? (
                      <button
                        type="button"
                        className="text-link outbound-inline-link"
                        onClick={() => openSenderDialog(false)}
                      >
                        Register an outbound email sender
                      </button>
                    ) : (
                      "Ask a workspace owner to register one."
                    )}
                  </p>
                ) : (
                  <table className="list-table">
                    <thead>
                      <tr>
                        <th>From address</th>
                        <th>Provider</th>
                        <th>Domain mode</th>
                        <th>Status</th>
                        <th>DNS preflight</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {outboundSenders.map((sender) => (
                        <tr key={sender.id}>
                          <td className="outbound-mono">{sender.fromAddress}</td>
                          <td>{sender.providerKind}</td>
                          <td>
                            {sender.isRootDomain &&
                            sender.dedicatedSecondaryDomain
                              ? "Dedicated secondary root"
                              : sender.isRootDomain
                                ? "Root domain"
                                : "Subdomain"}
                          </td>
                          <td>
                            <span
                              className={`badge${sender.status === "active" ? " success" : sender.status === "paused_circuit_breaker" ? " danger" : ""}`}
                            >
                              {sender.status}
                            </span>
                          </td>
                          <td>
                            {sender.dnsStatus ? (
                              sender.dnsStatus.ok ? (
                                <span className="badge success">Verified</span>
                              ) : (
                                <span
                                  className="badge danger"
                                  title={sender.dnsStatus.errors.join("; ")}
                                >
                                  {sender.dnsStatus.errors.join(", ") || "Failed"}
                                </span>
                              )
                            ) : (
                              "Not checked"
                            )}
                          </td>
                          <td>
                            {canManageSenders && (
                              <button
                                type="button"
                                className="quiet"
                                disabled={verifyingSenderId !== null}
                                onClick={() => void verifySenderDns(sender)}
                              >
                                {verifyingSenderId === sender.id
                                  ? "Verifying…"
                                  : "Verify DNS"}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            )}

            <OutboundWebhookPanel />
          </div>
        )}

        {view === "enrollments" && (
          <>
            {enrollments.length === 0 && !busy ? (
              <div className="empty-state">
                <ListBullets size={20} aria-hidden="true" />
                <h2>No enrollments yet</h2>
                <p>Enroll contacts from a CRM list or contact selection.</p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Recipient</th>
                    <th>Step</th>
                    <th>Status</th>
                    <th>Halt reason</th>
                    <th>Next send</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {enrollments.map((enr) => (
                    <tr key={enr.id}>
                      <td className="outbound-mono">{enr.recipientNormalized}</td>
                      <td>{enr.currentStepOrder}</td>
                      <td>
                        <span
                          className={`badge${enr.status === "active" ? " success" : ""}`}
                        >
                          {enr.status}
                        </span>
                      </td>
                      <td>{enr.haltReason ?? "—"}</td>
                      <td>
                        {enr.nextSendAt ? (
                          <time dateTime={enr.nextSendAt}>
                            {formatDateTime(enr.nextSendAt)}
                          </time>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="toolbar-actions">
                        {canWrite && enr.status === "active" && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() =>
                              void runAction(
                                "outbound.enrollment.pause",
                                { id: enr.id, expectedVersion: enr.version },
                                `Paused enrollment ${enr.recipientNormalized}`,
                              )
                            }
                          >
                            <Pause size={14} aria-hidden="true" />
                            Pause
                          </button>
                        )}
                        {canWrite && enr.status === "paused" && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() =>
                              void runAction(
                                "outbound.enrollment.resume",
                                { id: enr.id, expectedVersion: enr.version },
                                `Resumed enrollment ${enr.recipientNormalized}`,
                              )
                            }
                          >
                            <Play size={14} aria-hidden="true" />
                            Resume
                          </button>
                        )}
                        {canWrite &&
                          (enr.status === "active" ||
                            enr.status === "paused" ||
                            enr.status === "pending_approval") && (
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                void runAction(
                                  "outbound.enrollment.halt",
                                  {
                                    id: enr.id,
                                    expectedVersion: enr.version,
                                    reason: "manual_halt",
                                  },
                                  `Halted enrollment ${enr.recipientNormalized}`,
                                )
                              }
                            >
                              <StopCircle size={14} aria-hidden="true" />
                              Halt
                            </button>
                          )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "deliveries" && (
          <>
            {deliveries.length === 0 && !busy ? (
              <div className="empty-state">
                <PaperPlaneTilt size={20} aria-hidden="true" />
                <h2>No outbound deliveries yet</h2>
                <p>
                  Prepare a batch or activate a template-approved sequence to
                  populate deliveries.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Recipient</th>
                    <th>Subject</th>
                    <th>Step</th>
                    <th>Status</th>
                    <th>Feedback</th>
                    <th>Sent</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.map((deliv) => (
                    <tr key={deliv.id}>
                      <td className="outbound-mono">
                        {deliv.recipientNormalized}
                      </td>
                      <td>{deliv.renderedSubject}</td>
                      <td>{deliv.stepOrder}</td>
                      <td>
                        <span
                          className={`badge${deliv.status === "accepted" ? " success" : deliv.status === "blocked" || deliv.status === "rejected" ? " danger" : ""}`}
                        >
                          {deliv.status}
                        </span>
                      </td>
                      <td>{deliv.feedbackKind ?? "—"}</td>
                      <td>
                        {deliv.sentAt ? (
                          <time dateTime={deliv.sentAt}>
                            {formatDateTime(deliv.sentAt)}
                          </time>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="toolbar-actions">
                        {canManage && !deliv.feedbackKind && (
                          <>
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                void runAction(
                                  "outbound.delivery.recordFeedback",
                                  {
                                    deliveryId: deliv.id,
                                    kind: "hard_bounce",
                                  },
                                  `Recorded hard bounce for ${deliv.recipientNormalized}`,
                                )
                              }
                            >
                              Record bounce
                            </button>
                            <button
                              type="button"
                              className="quiet"
                              onClick={() =>
                                void runAction(
                                  "outbound.delivery.recordFeedback",
                                  {
                                    deliveryId: deliv.id,
                                    kind: "complaint",
                                  },
                                  `Recorded complaint for ${deliv.recipientNormalized}`,
                                )
                              }
                            >
                              Record complaint
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "health" && (
          <>
            {domainHealth.length === 0 && !busy ? (
              <div className="empty-state">
                <ShieldCheck size={20} aria-hidden="true" />
                <h2>No sender domain metrics yet</h2>
                <p>
                  Domain ramp stages and circuit breakers populate as sends
                  occur.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Domain</th>
                    <th>Ramp stage</th>
                    <th>Daily cap</th>
                    <th>Sent / Bounced / Complained</th>
                    <th>Circuit breaker</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {domainHealth.map((dh) => (
                    <tr key={dh.domainNormalized}>
                      <td className="outbound-mono">{dh.domainNormalized}</td>
                      <td>Stage {dh.rampStage}</td>
                      <td>{dh.dailyCap}/day</td>
                      <td>
                        {dh.sentCountTotal} / {dh.bouncedCountTotal} /{" "}
                        {dh.complainedCountTotal}
                      </td>
                      <td>
                        {dh.circuitBreakerPaused ? (
                          <span className="badge danger">
                            <WarningCircle size={12} aria-hidden="true" />{" "}
                            Paused ({dh.circuitBreakerReason ?? "tripped"})
                          </span>
                        ) : (
                          <span className="badge success">Healthy</span>
                        )}
                      </td>
                      <td>
                        {canManage && dh.circuitBreakerPaused && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() =>
                              void runAction(
                                "outbound.domainHealth.resetCircuitBreaker",
                                {
                                  domainNormalized: dh.domainNormalized,
                                  expectedVersion: dh.version,
                                },
                                `Reset circuit breaker for ${dh.domainNormalized}`,
                              )
                            }
                          >
                            Reset breaker
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "replies" && (
          <>
            {replies.length === 0 && !busy ? (
              <div className="empty-state">
                <ChatCircleText size={20} aria-hidden="true" />
                <h2>No reply events logged</h2>
                <p>
                  Inbound replies matching active enrollments will appear here.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>From</th>
                    <th>Domain</th>
                    <th>Match kind</th>
                    <th>Classification</th>
                    <th>Processed</th>
                  </tr>
                </thead>
                <tbody>
                  {replies.map((ev) => (
                    <tr key={ev.id}>
                      <td className="outbound-mono">{ev.fromAddress ?? "—"}</td>
                      <td className="outbound-mono">{ev.fromDomain ?? "—"}</td>
                      <td>
                        <span className="badge">{ev.matchKind}</span>
                      </td>
                      <td>
                        <span className="badge">{ev.classification}</span>
                      </td>
                      <td>
                        <time dateTime={ev.processedAt}>
                          {formatDateTime(ev.processedAt)}
                        </time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>

      <Dialog
        ref={seqDialogRef}
        aria-label={
          seqModal.sequence ? "Edit outbound sequence" : "New outbound sequence"
        }
        className="outbound-dialog"
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <SequenceEditor
          key={seqModal.opened}
          actions={actions}
          sequence={seqModal.sequence}
          mailboxes={mailboxes}
          busy={saving}
          setBusy={setSaving}
          onDone={(saved) => {
            seqDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>

      <Dialog
        ref={stepDialogRef}
        aria-label="Edit sequence step"
        className="outbound-dialog"
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        {stepModal.sequence && (
          <StepEditor
            key={stepModal.opened}
            actions={actions}
            sequence={stepModal.sequence}
            step={stepModal.step}
            busy={saving}
            setBusy={setSaving}
            onDone={(saved) => {
              stepDialogRef.current?.close();
              if (saved) setRevision((r) => r + 1);
            }}
          />
        )}
      </Dialog>

      <Dialog
        ref={mailboxDialogRef}
        aria-label={
          mailboxModal.mailbox ? "Edit outbound mailbox" : "Register mailbox"
        }
        className="outbound-dialog"
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        <MailboxEditor
          key={mailboxModal.opened}
          actions={actions}
          mailbox={mailboxModal.mailbox}
          outboundSenders={outboundSenders}
          linkedSenderIds={new Set(mailboxes.map((m) => m.emailSenderId))}
          initialSenderId={mailboxModal.initialSenderId}
          initialDraft={mailboxModal.draft}
          sendersLoading={sendersLoading}
          canReadSenders={canReadSenders}
          canManageSenders={canManageSenders}
          busy={saving}
          setBusy={setSaving}
          onRegisterSender={(draft) => {
            mailboxDialogRef.current?.close();
            openSenderDialog(true, draft);
          }}
          onDone={(saved) => {
            mailboxDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>

      <Dialog
        ref={senderDialogRef}
        aria-label="Register outbound email sender"
        className="outbound-dialog"
        onCancel={(e) => {
          if (saving) {
            e.preventDefault();
            return;
          }
          if (senderModal.returnToMailbox) {
            e.preventDefault();
            senderDialogRef.current?.close();
            openMailboxDialog(null, { draft: senderModal.savedMailboxDraft });
          }
        }}
      >
        <SenderEditor
          key={senderModal.opened}
          actions={actions}
          busy={saving}
          setBusy={setSaving}
          onDone={(createdSender) => {
            senderDialogRef.current?.close();
            if (createdSender) {
              setOutboundSenders((prev) => [
                createdSender,
                ...prev.filter((s) => s.id !== createdSender.id),
              ]);
              setNotice(
                `Registered sender ${createdSender.fromAddress}. Run Verify DNS once your DNS records are live.`,
              );
              setRevision((r) => r + 1);
              if (senderModal.returnToMailbox) {
                openMailboxDialog(null, {
                  initialSenderId: createdSender.id,
                  draft: senderModal.savedMailboxDraft
                    ? {
                        ...senderModal.savedMailboxDraft,
                        fromAddress: createdSender.fromAddress,
                        providerKind:
                          createdSender.providerKind === "custom"
                            ? "custom"
                            : "agentmail",
                      }
                    : null,
                });
              }
            } else if (senderModal.returnToMailbox) {
              openMailboxDialog(null, {
                draft: senderModal.savedMailboxDraft,
              });
            }
          }}
        />
      </Dialog>
    </section>
  );
}

function SequenceEditor({
  actions,
  sequence,
  mailboxes,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  sequence: OutboundSequence | null;
  mailboxes: readonly OutboundMailboxView[];
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  const [selectedMailboxes, setSelectedMailboxes] = useState<string[]>(() =>
    sequence
      ? [...sequence.senderMailboxIds]
      : mailboxes[0]
        ? [mailboxes[0].id]
        : [],
  );

  function toggleMailbox(id: string) {
    setRetryKey(crypto.randomUUID());
    setSelectedMailboxes((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  return (
    <form
      className="outbound-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        if (selectedMailboxes.length === 0) {
          setError("Select at least one sender mailbox.");
          return;
        }
        const fd = new FormData(e.currentTarget);
        const name = String(fd.get("name") ?? "").trim();
        const description = String(fd.get("description") ?? "").trim() || null;
        const approvalMode = String(fd.get("approvalMode") ?? "full_batch") as
          | "full_batch"
          | "template_approved";
        const targetCrmListId =
          String(fd.get("targetCrmListId") ?? "").trim() || null;
        const sendWindowStartHour = Number(
          fd.get("sendWindowStartHour") ?? "8",
        );
        const sendWindowEndHour = Number(fd.get("sendWindowEndHour") ?? "18");
        const sendWindowTz = String(fd.get("sendWindowTz") ?? "UTC").trim();
        const minJitterSeconds = Number(fd.get("minJitterSeconds") ?? "30");
        const maxJitterSeconds = Number(fd.get("maxJitterSeconds") ?? "240");
        const stopOnReply = fd.get("stopOnReply") === "on";
        const stopOnDomainReply = fd.get("stopOnDomainReply") === "on";

        setBusy(true);
        setError("");
        try {
          if (sequence) {
            await actions.execute(
              "outbound.sequence.update",
              {
                id: sequence.id,
                expectedVersion: sequence.version,
                name,
                description,
                senderMailboxIds: selectedMailboxes,
                targetCrmListId,
                approvalMode,
                stopOnReply,
                stopOnDomainReply,
                minJitterSeconds,
                maxJitterSeconds,
                sendWindowStartHour,
                sendWindowEndHour,
                sendWindowTz,
              },
              retryKey,
            );
          } else {
            await actions.execute(
              "outbound.sequence.create",
              {
                name,
                description,
                senderMailboxIds: selectedMailboxes,
                targetCrmListId,
                approvalMode,
                stopOnReply,
                stopOnDomainReply,
                minJitterSeconds,
                maxJitterSeconds,
                sendWindowStartHour,
                sendWindowEndHour,
                sendWindowTz,
              },
              retryKey,
            );
          }
          onDone(true);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{sequence ? `Edit ${sequence.name}` : "New outbound sequence"}</h2>
      <div>
        <label htmlFor="seq-name">Name</label>
        <input
          id="seq-name"
          name="name"
          defaultValue={sequence?.name ?? ""}
          required
        />
      </div>
      <div>
        <label htmlFor="seq-desc">Description</label>
        <input
          id="seq-desc"
          name="description"
          defaultValue={sequence?.description ?? ""}
        />
      </div>
      <div>
        <span>Sender mailbox pool</span>
        <div className="outbound-mailbox-pool">
          {mailboxes.length === 0 ? (
            <p>No mailboxes registered yet.</p>
          ) : (
            mailboxes.map((box) => (
              <label key={box.id} className="outbound-check">
                <input
                  type="checkbox"
                  checked={selectedMailboxes.includes(box.id)}
                  onChange={() => toggleMailbox(box.id)}
                />
                <span>
                  {box.label} ({box.fromAddress})
                </span>
              </label>
            ))
          )}
        </div>
      </div>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="seq-approval">Approval mode</label>
          <select
            id="seq-approval"
            name="approvalMode"
            defaultValue={sequence?.approvalMode ?? "full_batch"}
          >
            <option value="full_batch">Full batch approval</option>
            <option value="template_approved">Template approved</option>
          </select>
        </div>
        <div>
          <label htmlFor="seq-list">Target CRM list ID (optional)</label>
          <input
            id="seq-list"
            name="targetCrmListId"
            defaultValue={sequence?.targetCrmListId ?? ""}
            placeholder="UUID"
          />
        </div>
      </div>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="seq-start-hour">Window start (hour)</label>
          <input
            id="seq-start-hour"
            name="sendWindowStartHour"
            type="number"
            min={0}
            max={23}
            defaultValue={sequence?.sendWindowStartHour ?? 8}
            required
          />
        </div>
        <div>
          <label htmlFor="seq-end-hour">Window end (hour)</label>
          <input
            id="seq-end-hour"
            name="sendWindowEndHour"
            type="number"
            min={1}
            max={24}
            defaultValue={sequence?.sendWindowEndHour ?? 18}
            required
          />
        </div>
        <div>
          <label htmlFor="seq-tz">Time zone (IANA)</label>
          <input
            id="seq-tz"
            name="sendWindowTz"
            defaultValue={sequence?.sendWindowTz ?? "UTC"}
            required
          />
        </div>
      </div>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="seq-min-jitter">Min jitter (seconds)</label>
          <input
            id="seq-min-jitter"
            name="minJitterSeconds"
            type="number"
            min={0}
            max={86400}
            defaultValue={sequence?.minJitterSeconds ?? 30}
            required
          />
        </div>
        <div>
          <label htmlFor="seq-max-jitter">Max jitter (seconds)</label>
          <input
            id="seq-max-jitter"
            name="maxJitterSeconds"
            type="number"
            min={0}
            max={86400}
            defaultValue={sequence?.maxJitterSeconds ?? 240}
            required
          />
        </div>
      </div>
      <label className="outbound-check">
        <input
          type="checkbox"
          name="stopOnReply"
          defaultChecked={sequence?.stopOnReply ?? true}
        />
        Stop enrollment on reply
      </label>
      <label className="outbound-check">
        <input
          type="checkbox"
          name="stopOnDomainReply"
          defaultChecked={sequence?.stopOnDomainReply ?? false}
        />
        Stop on company domain reply (excludes consumer &amp; system senders)
      </label>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save sequence"}
        </button>
      </div>
    </form>
  );
}

function StepEditor({
  actions,
  sequence,
  step,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  sequence: OutboundSequence;
  step: OutboundSequenceStep | null;
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  return (
    <form
      className="outbound-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fd = new FormData(e.currentTarget);
        const stepOrder = Number(fd.get("stepOrder") ?? "1");
        const delayDays = Number(fd.get("delayDays") ?? "0");
        const delayHours = Number(fd.get("delayHours") ?? "0");
        const subjectTemplate = String(fd.get("subjectTemplate") ?? "").trim();
        const bodyTemplate = String(fd.get("bodyTemplate") ?? "").trim();
        const replyInThread = fd.get("replyInThread") === "on";

        setBusy(true);
        setError("");
        try {
          await actions.execute(
            "outbound.sequence.step.upsert",
            {
              sequenceId: sequence.id,
              stepOrder,
              ...(step?.subjectTemplate ? { expectedVersion: step.version } : {}),
              delayDays,
              delayHours,
              subjectTemplate,
              bodyTemplate,
              replyInThread,
            },
            retryKey,
          );
          onDone(true);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>
        {sequence.name} — Step {step?.stepOrder ?? 1}
      </h2>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="step-order">Step order</label>
          <input
            id="step-order"
            name="stepOrder"
            type="number"
            min={1}
            max={50}
            defaultValue={step?.stepOrder ?? 1}
            required
          />
        </div>
        <div>
          <label htmlFor="step-delay-days">Delay (days)</label>
          <input
            id="step-delay-days"
            name="delayDays"
            type="number"
            min={0}
            max={365}
            defaultValue={step?.delayDays ?? 0}
            required
          />
        </div>
        <div>
          <label htmlFor="step-delay-hours">Delay (hours)</label>
          <input
            id="step-delay-hours"
            name="delayHours"
            type="number"
            min={0}
            max={23}
            defaultValue={step?.delayHours ?? 0}
            required
          />
        </div>
      </div>
      <div>
        <label htmlFor="step-subject">
          Subject template (single line, plain text)
        </label>
        <input
          id="step-subject"
          name="subjectTemplate"
          maxLength={998}
          defaultValue={step?.subjectTemplate ?? ""}
          placeholder="Quick question for {{firstName}}"
          required
        />
      </div>
      <div>
        <label htmlFor="step-body">Plain-text body template</label>
        <textarea
          id="step-body"
          name="bodyTemplate"
          rows={8}
          maxLength={20000}
          defaultValue={step?.bodyTemplate ?? ""}
          placeholder={"Hi {{firstName}},\n\n..."}
          required
        />
      </div>
      <label className="outbound-check">
        <input
          type="checkbox"
          name="replyInThread"
          defaultChecked={step?.replyInThread ?? true}
        />
        Send follow-ups in the original email thread
      </label>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save step"}
        </button>
      </div>
    </form>
  );
}

function OutboundWebhookPanel() {
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState<"" | "copied" | "failed">("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setOrigin(window.location.origin);
    return () => clearTimeout(timer.current);
  }, []);

  const webhookUrl = origin
    ? `${origin}/webhooks/email/outbound`
    : "/webhooks/email/outbound";

  async function copyUrl() {
    let next: "copied" | "failed" = "failed";
    try {
      await navigator.clipboard.writeText(webhookUrl);
      next = "copied";
    } catch {
      // Clipboard unavailable on insecure origin or denied permission.
    }
    setCopied(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(""), 2000);
  }

  return (
    <section
      className="module-section outbound-settings-card"
      aria-labelledby="outbound-webhook-title"
    >
      <div className="module-section-heading">
        <div>
          <h2 id="outbound-webhook-title">Outbound delivery webhook</h2>
          <p>
            Configure AgentMail to post bounce and complaint events to this
            workspace so deliverability circuit breakers and suppressions stay
            up to date.
          </p>
        </div>
      </div>
      <div className="outbound-webhook-url">
        <label htmlFor="outbound-webhook-url-input">
          Outbound webhook URL
          <input
            id="outbound-webhook-url-input"
            aria-label="Outbound webhook URL"
            className="outbound-mono"
            readOnly
            value={webhookUrl}
            onFocus={(event) => event.target.select()}
          />
        </label>
        <button type="button" className="quiet" onClick={() => void copyUrl()}>
          {copied === "copied"
            ? "Copied"
            : copied === "failed"
              ? "Copy failed"
              : "Copy URL"}
        </button>
        <span role="status" className="sr-only">
          {copied === "copied"
            ? "Copied outbound webhook URL to the clipboard."
            : copied === "failed"
              ? "Could not copy. Select the URL and copy it manually."
              : ""}
        </span>
      </div>
      <ol className="outbound-setup-steps">
        <li>
          In AgentMail, create a webhook pointing to the URL above and subscribe
          to <code>message.bounced</code> and <code>message.complained</code>.
        </li>
        <li>
          Open{" "}
          <a className="text-link" href="/catalog">
            the app catalog
          </a>
          , select <strong>Outbound</strong>, and paste the Standard Webhooks
          signing secret (<code>whsec_…</code>) into{" "}
          <strong>Outbound email webhook signing secret</strong> (or set{" "}
          <code>OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET</code> on the
          server).
        </li>
      </ol>
    </section>
  );
}

const OUTBOUND_TRANSPORT = EmailTransportKind.options.find((t) =>
  t.endsWith(".outbound"),
)!;

function looksLikeRootEmailDomain(address: string): boolean {
  const at = address.lastIndexOf("@");
  if (at < 0) return false;
  const domain = address.slice(at + 1).trim();
  if (!domain || !domain.includes(".")) return false;
  return isApexDomainWithRoots(domain);
}

function SenderEditor({
  actions,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(created: EmailSender | null): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  const [fromAddress, setFromAddress] = useState("");
  const [senderKey, setSenderKey] = useState("");
  const [senderKeyTouched, setSenderKeyTouched] = useState(false);
  const [providerKind, setProviderKind] = useState<"agentmail" | "custom">(
    "agentmail",
  );
  const [dedicatedSecondaryDomain, setDedicatedSecondaryDomain] =
    useState(false);
  const [dailyCap, setDailyCap] = useState("10");

  const showRootDomainHint =
    looksLikeRootEmailDomain(fromAddress) && !dedicatedSecondaryDomain;

  return (
    <form
      className="outbound-form-grid"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const normalizedFrom = fromAddress.trim().toLowerCase();
        const resolvedKey =
          senderKey.trim() || `outbound:${normalizedFrom}`;
        const parsedCap = Number(dailyCap);
        setBusy(true);
        setError("");
        try {
          const created = EmailSender.parse(
            await actions.execute(
              "workspace.email.sender.register",
              {
                senderKey: resolvedKey,
                module: "outbound",
                fromAddress: normalizedFrom,
                mailLane: "outbound_1to1",
                providerKind,
                transport: OUTBOUND_TRANSPORT,
                ...(dedicatedSecondaryDomain
                  ? { dedicatedSecondaryDomain: true }
                  : {}),
                ...(Number.isInteger(parsedCap) && parsedCap >= 1
                  ? { dailyCap: parsedCap }
                  : {}),
              },
              retryKey,
            ),
          );
          onDone(created);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>Register outbound email sender</h2>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="sender-from">From address</label>
          <input
            id="sender-from"
            name="fromAddress"
            type="email"
            value={fromAddress}
            onChange={(e) => {
              const next = e.target.value;
              setFromAddress(next);
              if (!senderKeyTouched) {
                const trimmed = next.trim().toLowerCase();
                setSenderKey(trimmed ? `outbound:${trimmed}` : "");
              }
              setRetryKey(crypto.randomUUID());
            }}
            placeholder="alex@tryexample.com"
            required
          />
        </div>
        <div>
          <label htmlFor="sender-provider">Provider</label>
          <select
            id="sender-provider"
            name="providerKind"
            value={providerKind}
            onChange={(e) => {
              setProviderKind(e.target.value as "agentmail" | "custom");
              setRetryKey(crypto.randomUUID());
            }}
          >
            <option value="agentmail">AgentMail</option>
            <option value="custom">Custom 1:1</option>
          </select>
        </div>
      </div>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="sender-key">Sender key</label>
          <input
            id="sender-key"
            name="senderKey"
            value={senderKey}
            onChange={(e) => {
              setSenderKey(e.target.value);
              setSenderKeyTouched(true);
              setRetryKey(crypto.randomUUID());
            }}
            placeholder="outbound:alex@tryexample.com"
            required
          />
        </div>
        <div>
          <label htmlFor="sender-cap">Initial daily cap</label>
          <input
            id="sender-cap"
            name="dailyCap"
            type="number"
            min={1}
            max={100000}
            value={dailyCap}
            onChange={(e) => {
              setDailyCap(e.target.value);
              setRetryKey(crypto.randomUUID());
            }}
            required
          />
        </div>
      </div>
      <div>
        <label className="outbound-check">
          <input
            id="sender-dedicated-secondary"
            type="checkbox"
            name="dedicatedSecondaryDomain"
            checked={dedicatedSecondaryDomain}
            onChange={(e) => {
              setDedicatedSecondaryDomain(e.target.checked);
              setRetryKey(crypto.randomUUID());
            }}
          />
          <span>
            Dedicated secondary outreach domain (allow root/apex domain)
          </span>
        </label>
        <p className="record-caption">
          Check this when sending from a dedicated lookalike/outreach domain
          separate from your primary workspace and transactional domains. Root
          domains matching your workspace public URL or transactional senders
          are always blocked.
        </p>
        {showRootDomainHint && (
          <p className="notice" role="status">
            This address uses a root/apex domain. Confirm{" "}
            <strong>Dedicated secondary outreach domain</strong> above if it is
            a dedicated outreach domain, or use a dedicated subdomain.
          </p>
        )}
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(null)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Registering…" : "Register sender"}
        </button>
      </div>
    </form>
  );
}

function MailboxEditor({
  actions,
  mailbox,
  outboundSenders,
  linkedSenderIds,
  initialSenderId,
  initialDraft,
  sendersLoading,
  canReadSenders,
  canManageSenders,
  busy,
  setBusy,
  onRegisterSender,
  onDone,
}: {
  actions: ActionClient;
  mailbox: OutboundMailboxView | null;
  outboundSenders: readonly EmailSender[];
  linkedSenderIds: ReadonlySet<string>;
  initialSenderId: string | null;
  initialDraft: MailboxDraft | null;
  sendersLoading: boolean;
  canReadSenders: boolean;
  canManageSenders: boolean;
  busy: boolean;
  setBusy(value: boolean): void;
  onRegisterSender(draft: MailboxDraft): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());
  const compatibleSenders = outboundSenders.filter(
    (sender) =>
      sender.mailLane === "outbound_1to1" &&
      sender.transport === OUTBOUND_TRANSPORT &&
      (sender.providerKind === "agentmail" || sender.providerKind === "custom"),
  );
  const eligibleSenders = compatibleSenders.filter(
    (sender) => !linkedSenderIds.has(sender.id),
  );
  const defaultSender =
    (initialSenderId
      ? eligibleSenders.find((sender) => sender.id === initialSenderId)
      : undefined) ??
    eligibleSenders[0] ??
    null;

  const [label, setLabel] = useState<string>(
    mailbox?.label ?? initialDraft?.label ?? "",
  );
  const [selectedSenderId, setSelectedSenderId] = useState<string>(
    mailbox?.emailSenderId ?? defaultSender?.id ?? "",
  );
  const [providerKind, setProviderKind] = useState<"agentmail" | "custom">(
    mailbox?.providerKind ??
      initialDraft?.providerKind ??
      (defaultSender?.providerKind === "custom" ? "custom" : "agentmail"),
  );
  const [fromAddress, setFromAddress] = useState<string>(
    mailbox?.fromAddress ??
      initialDraft?.fromAddress ??
      (defaultSender && !defaultSender.fromAddress.startsWith("*@")
        ? defaultSender.fromAddress
        : ""),
  );
  const [providerInboxId, setProviderInboxId] = useState<string>(
    mailbox?.providerInboxId ?? initialDraft?.providerInboxId ?? "",
  );
  const [apiKey, setApiKey] = useState<string>(initialDraft?.apiKey ?? "");
  const [minSpacingSeconds, setMinSpacingSeconds] = useState<string>(
    String(mailbox?.minSpacingSeconds ?? initialDraft?.minSpacingSeconds ?? 180),
  );
  const [enabled, setEnabled] = useState<boolean>(
    mailbox?.enabled ?? initialDraft?.enabled ?? true,
  );

  // Keep selected sender synchronized if options arrive after the modal opens.
  useEffect(() => {
    if (mailbox) return;
    if (
      selectedSenderId &&
      eligibleSenders.some((sender) => sender.id === selectedSenderId)
    ) {
      return;
    }
    const next =
      (initialSenderId
        ? eligibleSenders.find((sender) => sender.id === initialSenderId)
        : undefined) ??
      eligibleSenders[0] ??
      null;
    if (!next) {
      if (selectedSenderId !== "") setSelectedSenderId("");
      return;
    }
    setSelectedSenderId(next.id);
    if (!next.fromAddress.startsWith("*@")) {
      setFromAddress(next.fromAddress);
    }
    if (next.providerKind === "agentmail" || next.providerKind === "custom") {
      setProviderKind(next.providerKind);
    }
  }, [mailbox, eligibleSenders, selectedSenderId, initialSenderId]);

  function handleSenderChange(nextSenderId: string) {
    setSelectedSenderId(nextSenderId);
    setRetryKey(crypto.randomUUID());
    const found = eligibleSenders.find((sender) => sender.id === nextSenderId);
    if (found) {
      if (!found.fromAddress.startsWith("*@")) {
        setFromAddress(found.fromAddress);
      }
      if (found.providerKind === "agentmail" || found.providerKind === "custom") {
        setProviderKind(found.providerKind);
      }
    }
  }

  function currentDraft(): MailboxDraft {
    return {
      label,
      providerKind,
      fromAddress,
      providerInboxId,
      apiKey,
      minSpacingSeconds,
      enabled,
    };
  }

  const canSubmitNew =
    canReadSenders &&
    !sendersLoading &&
    eligibleSenders.length > 0 &&
    selectedSenderId.trim().length > 0;

  return (
    <form
      className="outbound-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const trimmedLabel = label.trim();
        const emailSenderId = selectedSenderId.trim();
        const trimmedFrom = fromAddress.trim();
        const trimmedInboxId = providerInboxId.trim() || null;
        const trimmedApiKey = apiKey.trim();
        const parsedSpacing = Number(minSpacingSeconds || "180");

        if (!mailbox && !emailSenderId) {
          setError("Select an outbound_1to1 email sender first.");
          return;
        }

        setBusy(true);
        setError("");
        try {
          if (mailbox) {
            await actions.execute(
              "outbound.mailbox.update",
              {
                id: mailbox.id,
                expectedVersion: mailbox.version,
                label: trimmedLabel,
                providerInboxId: trimmedInboxId,
                ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
                minSpacingSeconds: parsedSpacing,
                enabled,
              },
              retryKey,
            );
          } else {
            await actions.execute(
              "outbound.mailbox.register",
              {
                emailSenderId,
                label: trimmedLabel,
                providerKind,
                fromAddress: trimmedFrom,
                providerInboxId: trimmedInboxId,
                ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
                minSpacingSeconds: parsedSpacing,
                enabled,
              },
              retryKey,
            );
          }
          onDone(true);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{mailbox ? `Edit ${mailbox.label}` : "Register outbound mailbox"}</h2>
      <div className="outbound-form-row">
        <div>
          <label htmlFor="mb-label">Label</label>
          <input
            id="mb-label"
            name="label"
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
              setRetryKey(crypto.randomUUID());
            }}
            required
          />
        </div>
        <div>
          <label htmlFor="mb-provider">Provider</label>
          <select
            id="mb-provider"
            name="providerKind"
            value={providerKind}
            onChange={(e) => {
              setProviderKind(e.target.value as "agentmail" | "custom");
              setRetryKey(crypto.randomUUID());
            }}
            disabled={Boolean(mailbox)}
          >
            <option value="agentmail">AgentMail</option>
            <option value="custom">Custom 1:1</option>
          </select>
        </div>
      </div>
      {!mailbox && (
        <div className="outbound-form-row">
          <div>
            <label htmlFor="mb-sender-id">Core email sender</label>
            {!canReadSenders ? (
              <div className="outbound-empty-sender-help" role="status">
                <p>
                  Listing workspace email senders requires{" "}
                  <code>email:read</code> permission.
                </p>
              </div>
            ) : sendersLoading ? (
              <div className="outbound-empty-sender-help" role="status">
                <p>Loading outbound email senders…</p>
              </div>
            ) : eligibleSenders.length > 0 ? (
              <select
                id="mb-sender-id"
                name="emailSenderId"
                value={selectedSenderId}
                onChange={(e) => handleSenderChange(e.target.value)}
                required
              >
                {eligibleSenders.map((sender) => (
                  <option key={sender.id} value={sender.id}>
                    {sender.fromAddress} ({sender.status})
                  </option>
                ))}
              </select>
            ) : (
              <div className="outbound-empty-sender-help" role="status">
                <p>
                  {compatibleSenders.length > 0
                    ? "All compatible outbound_1to1 email senders are already linked to outbound mailboxes."
                    : "No compatible outbound_1to1 email sender exists yet."}
                </p>
                {canManageSenders ? (
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => onRegisterSender(currentDraft())}
                  >
                    Register outbound email sender
                  </button>
                ) : (
                  <p className="record-caption">
                    Ask a workspace owner to register an{" "}
                    <code>outbound_1to1</code> email sender first.
                  </p>
                )}
              </div>
            )}
          </div>
          <div>
            <label htmlFor="mb-from">From address</label>
            <input
              id="mb-from"
              name="fromAddress"
              type="email"
              value={fromAddress}
              onChange={(e) => {
                setFromAddress(e.target.value);
                setRetryKey(crypto.randomUUID());
              }}
              placeholder="alex@tryexample.com"
              required
            />
          </div>
        </div>
      )}
      <div className="outbound-form-row">
        <div>
          <label htmlFor="mb-inbox-id">Provider inbox ID (optional)</label>
          <input
            id="mb-inbox-id"
            name="providerInboxId"
            value={providerInboxId}
            onChange={(e) => {
              setProviderInboxId(e.target.value);
              setRetryKey(crypto.randomUUID());
            }}
          />
        </div>
        <div>
          <label htmlFor="mb-spacing">Min spacing (seconds)</label>
          <input
            id="mb-spacing"
            name="minSpacingSeconds"
            type="number"
            min={10}
            max={86400}
            value={minSpacingSeconds}
            onChange={(e) => {
              setMinSpacingSeconds(e.target.value);
              setRetryKey(crypto.randomUUID());
            }}
            required
          />
        </div>
      </div>
      <div>
        <label htmlFor="mb-api-key">
          {mailbox
            ? "Replace provider API key (optional)"
            : providerKind === "agentmail"
              ? "AgentMail API key (sealed at rest — required before sending)"
              : "Provider API key (optional, sealed at rest)"}
        </label>
        <input
          id="mb-api-key"
          name="apiKey"
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value);
            setRetryKey(crypto.randomUUID());
          }}
        />
        {!mailbox && providerKind === "agentmail" && (
          <p className="record-caption">
            AgentMail deliveries fail until an API key is configured on this
            mailbox.
          </p>
        )}
      </div>
      <label className="outbound-check">
        <input
          type="checkbox"
          name="enabled"
          checked={enabled}
          onChange={(e) => {
            setEnabled(e.target.checked);
            setRetryKey(crypto.randomUUID());
          }}
        />
        Mailbox enabled
      </label>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="primary"
          disabled={busy || (!mailbox && !canSubmitNew)}
        >
          {busy ? "Saving…" : "Save mailbox"}
        </button>
      </div>
    </form>
  );
}

function OutboundSequenceRecordView({
  reference,
  actions,
  onUnavailable,
}: RecordPageProps) {
  const [sequence, setSequence] = useState<OutboundSequence | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!actions) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    actions
      .execute("outbound.sequence.get", { id: reference.id })
      .then((res) => {
        if (!cancelled) {
          setSequence(OutboundSequence.parse(res));
          onUnavailable?.(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          if (isUnavailable(err)) onUnavailable?.(true);
          setError(errorText(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, onUnavailable]);

  if (!actions) {
    return <p>Sign in to view sequence details.</p>;
  }
  if (loading) {
    return <p role="status">Loading outbound sequence…</p>;
  }
  if (error) {
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  }
  if (!sequence) {
    return <p>Sequence not found.</p>;
  }

  return (
    <div className="outbound-form-grid">
      <div>
        <h2>{sequence.name}</h2>
        {sequence.description && <p>{sequence.description}</p>}
        <p>
          Status: <span className="badge">{sequence.status}</span> · Approval:{" "}
          <code>{sequence.approvalMode}</code> · Window:{" "}
          {sequence.sendWindowStartHour}:00–{sequence.sendWindowEndHour}:00{" "}
          {sequence.sendWindowTz}
        </p>
      </div>
      <div className="outbound-steps-list">
        {(sequence.steps ?? []).length === 0 ? (
          <p>No steps configured yet.</p>
        ) : (
          (sequence.steps ?? []).map((step) => (
            <article key={step.id} className="outbound-step-card">
              <div className="outbound-step-header">
                <strong>Step {step.stepOrder}</strong>
                <span>
                  Delay: {step.delayDays}d {step.delayHours}h ·{" "}
                  {step.replyInThread ? "In-thread" : "New thread"}
                </span>
              </div>
              <div>
                <strong>Subject:</strong> {step.subjectTemplate}
              </div>
              <pre className="outbound-plain-body">{step.bodyTemplate}</pre>
            </article>
          ))
        )}
      </div>
    </div>
  );
}

const sequenceRecordContribution: WebRecordContribution = {
  type: "sequence",
  title: "Outbound sequence",
  component: OutboundSequenceRecordView,
  resolve: async ({ reference, actions }) => {
    try {
      const raw = await actions.execute("outbound.sequence.get", {
        id: reference.id,
      });
      const seq = OutboundSequence.parse(raw);
      return {
        title: seq.name,
        status: seq.status,
        subtitle: `${seq.senderMailboxIds.length} mailbox(es) · ${seq.approvalMode}`,
      };
    } catch {
      return null;
    }
  },
};

export const webModule: WebModule = {
  manifest,
  title: "Outbound",
  description:
    "Approval-gated 1:1 outbound email sequences, multi-mailbox pacing, and reply stop controls.",
  icon: PaperPlaneTilt,
  viewLabel: "Outbound views",
  layout: "workspace",
  component: OutboundPage,
  records: [sequenceRecordContribution],
};
