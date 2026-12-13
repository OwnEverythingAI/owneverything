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
  const [enrollments, setEnrollments] = useState<OutboundEnrollment[]>([]);
  const [deliveries, setDeliveries] = useState<OutboundDelivery[]>([]);
  const [domainHealth, setDomainHealth] = useState<OutboundDomainHealth[]>([]);
  const [replies, setReplies] = useState<OutboundReplyEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
    opened: number;
  }>({ mailbox: null, opened: 0 });

  const seqDialogRef = useRef<HTMLDialogElement>(null);
  const stepDialogRef = useRef<HTMLDialogElement>(null);
  const mailboxDialogRef = useRef<HTMLDialogElement>(null);

  const canWrite = actions.permissions.includes("outbound:write");
  const canSend = actions.permissions.includes("outbound:send");
  const canManage = actions.permissions.includes("outbound:manage");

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
    let cancelled = false;
    setError("");
    setBusy(true);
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
          const res = await actions.execute("outbound.mailbox.list", {});
          if (!cancelled) setMailboxes(z.array(OutboundMailboxView).parse(res));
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
        if (!cancelled) setError(errorText(err));
      } finally {
        if (!cancelled) setBusy(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [actions, view, revision, records?.revision]);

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

  function openMailboxDialog(mailbox: OutboundMailboxView | null) {
    setMailboxModal((prev) => ({ mailbox, opened: prev.opened + 1 }));
    mailboxDialogRef.current?.showModal();
  }

  async function runAction(
    name: string,
    input: unknown,
    successMessage: string,
  ) {
    setError("");
    setNotice("");
    try {
      await actions.execute(name, input, crypto.randomUUID());
      setNotice(successMessage);
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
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
      {error && (
        <p className="notice danger" role="alert">
          {error}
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
          <>
            {mailboxes.length === 0 && !busy ? (
              <div className="empty-state">
                <Envelope size={20} aria-hidden="true" />
                <h2>No outbound mailboxes registered</h2>
                <p>
                  Link an `outbound_1to1` email sender to populate sequence send
                  pools.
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
          </>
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
          busy={saving}
          setBusy={setSaving}
          onDone={(saved) => {
            mailboxDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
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

function MailboxEditor({
  actions,
  mailbox,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  mailbox: OutboundMailboxView | null;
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
        const label = String(fd.get("label") ?? "").trim();
        const emailSenderId = String(fd.get("emailSenderId") ?? "").trim();
        const providerKind = String(fd.get("providerKind") ?? "agentmail") as
          | "agentmail"
          | "custom";
        const fromAddress = String(fd.get("fromAddress") ?? "").trim();
        const providerInboxId =
          String(fd.get("providerInboxId") ?? "").trim() || null;
        const apiKey = String(fd.get("apiKey") ?? "").trim();
        const minSpacingSeconds = Number(fd.get("minSpacingSeconds") ?? "180");
        const enabled = fd.get("enabled") === "on";

        setBusy(true);
        setError("");
        try {
          if (mailbox) {
            await actions.execute(
              "outbound.mailbox.update",
              {
                id: mailbox.id,
                expectedVersion: mailbox.version,
                label,
                providerInboxId,
                ...(apiKey ? { apiKey } : {}),
                minSpacingSeconds,
                enabled,
              },
              retryKey,
            );
          } else {
            await actions.execute(
              "outbound.mailbox.register",
              {
                emailSenderId,
                label,
                providerKind,
                fromAddress,
                providerInboxId,
                ...(apiKey ? { apiKey } : {}),
                minSpacingSeconds,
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
            defaultValue={mailbox?.label ?? ""}
            required
          />
        </div>
        <div>
          <label htmlFor="mb-provider">Provider</label>
          <select
            id="mb-provider"
            name="providerKind"
            defaultValue={mailbox?.providerKind ?? "agentmail"}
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
            <label htmlFor="mb-sender-id">Core email sender ID</label>
            <input
              id="mb-sender-id"
              name="emailSenderId"
              placeholder="UUID"
              required
            />
          </div>
          <div>
            <label htmlFor="mb-from">From address</label>
            <input
              id="mb-from"
              name="fromAddress"
              type="email"
              placeholder="alex@outreach.example.com"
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
            defaultValue={mailbox?.providerInboxId ?? ""}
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
            defaultValue={mailbox?.minSpacingSeconds ?? 180}
            required
          />
        </div>
      </div>
      <div>
        <label htmlFor="mb-api-key">
          {mailbox
            ? "Replace provider API key (optional)"
            : "Provider API key (optional, sealed at rest)"}
        </label>
        <input
          id="mb-api-key"
          name="apiKey"
          type="password"
          autoComplete="off"
        />
      </div>
      <label className="outbound-check">
        <input
          type="checkbox"
          name="enabled"
          defaultChecked={mailbox?.enabled ?? true}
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
        <button type="submit" className="primary" disabled={busy}>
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
