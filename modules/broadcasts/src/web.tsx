import "./broadcasts.css";
import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Clock } from "@phosphor-icons/react/Clock";
import { EnvelopeSimple } from "@phosphor-icons/react/EnvelopeSimple";
import { Megaphone } from "@phosphor-icons/react/Megaphone";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { Pause } from "@phosphor-icons/react/Pause";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Plus } from "@phosphor-icons/react/Plus";
import { Prohibit } from "@phosphor-icons/react/Prohibit";
import { Trash } from "@phosphor-icons/react/Trash";
import { Users } from "@phosphor-icons/react/Users";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  BroadcastAudiencePreviewView,
  BroadcastCampaignPage,
  BroadcastCampaignStatus,
  BroadcastCampaignView,
  BroadcastDeliveryPage,
  BroadcastDeliveryView,
  BroadcastProviderKind,
  BroadcastSenderPage,
  BroadcastSenderStatus,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  BroadcastSuppressionReason,
  BroadcastSuppressionView,
  CompanyRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  parsePendingApprovalOutcome,
  type ActionClient,
  type ModulePageProps,
  type PendingApprovalOutcomeDescriptor,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";

type CampaignView = z.infer<typeof BroadcastCampaignView>;
type CampaignStatus = z.infer<typeof BroadcastCampaignStatus>;
type DeliveryView = z.infer<typeof BroadcastDeliveryView>;
type ProviderKind = z.infer<typeof BroadcastProviderKind>;
type SenderView = z.infer<typeof BroadcastSenderView>;
type SenderStatus = z.infer<typeof BroadcastSenderStatus>;
type SuppressionView = z.infer<typeof BroadcastSuppressionView>;
type SuppressionReason = z.infer<typeof BroadcastSuppressionReason>;
type AudiencePreview = z.infer<typeof BroadcastAudiencePreviewView>;

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const PAGE_SIZE = 50;

const BroadcastsViewState = z.object({
  tab: z.enum(["campaigns", "senders", "suppressions"]).catch("campaigns"),
  status: BroadcastCampaignStatus.optional().catch(undefined),
  campaignId: z.uuid().optional().catch(undefined),
});

const SENDER_STATUS_LABELS: Record<SenderStatus, string> = {
  pending_dns: "Pending DNS",
  active: "Active",
  paused_circuit_breaker: "Paused (Circuit Breaker)",
  disabled: "Disabled",
};

const SENDER_STATUS_BADGE_CLASS: Record<SenderStatus, string> = {
  pending_dns: "badge warning",
  active: "badge success",
  paused_circuit_breaker: "badge danger",
  disabled: "badge",
};

function deriveSenderKey(fromAddress: string): string {
  const cleaned = fromAddress
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/g, "");
  return cleaned.length >= 2 ? cleaned : "broadcast-sender";
}

const STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  sending: "Sending",
  paused: "Paused",
  paused_circuit_breaker: "Paused (Circuit Breaker)",
  paused_policy_revoked: "Paused (policy revoked)",
  sent: "Sent",
  cancelled: "Cancelled",
};

const STATUS_BADGE_CLASS: Record<CampaignStatus, string> = {
  draft: "badge",
  scheduled: "badge info",
  sending: "badge warning",
  paused: "badge warning",
  paused_circuit_breaker: "badge danger",
  paused_policy_revoked: "badge danger",
  sent: "badge success",
  cancelled: "badge",
};

function BroadcastsPage(props: ModulePageProps) {
  if (props.actions) {
    return <LiveBroadcasts {...props} actions={props.actions} />;
  }
  return (
    <section
      className="module-page broadcasts-page"
      aria-labelledby="broadcasts-title"
    >
      <div className="page-heading">
        <div>
          <h1 id="broadcasts-title">Broadcasts</h1>
          <p>
            Audience email campaigns, scheduled delivery, suppression lists, and
            one-click unsubscribe.
          </p>
        </div>
      </div>
      <div className="empty-state">
        <Megaphone size={20} aria-hidden="true" />
        <h2>This preview contains no campaign data</h2>
        <p>Sign in to a workspace to create and send audience campaigns.</p>
      </div>
    </section>
  );
}

function LiveBroadcasts({
  actions,
  confirm,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localState, setLocalState] = useState<Record<string, unknown>>({});
  const [campaigns, setCampaigns] = useState<CampaignView[]>([]);
  const [nextCampaignCursor, setNextCampaignCursor] = useState<string | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  const [selected, setSelected] = useState<CampaignView | null>(null);
  const [preview, setPreview] = useState<AudiencePreview | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryView[]>([]);
  const [nextDeliveryCursor, setNextDeliveryCursor] = useState<string | null>(
    null,
  );
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);

  const [senders, setSenders] = useState<SenderView[]>([]);
  const [nextSenderCursor, setNextSenderCursor] = useState<string | null>(null);
  const [sendersBusy, setSendersBusy] = useState(false);
  const [sendersError, setSendersError] = useState("");
  const [verifyingSenderId, setVerifyingSenderId] = useState<string | null>(
    null,
  );

  const [suppressions, setSuppressions] = useState<SuppressionView[]>([]);
  const [nextSuppressionCursor, setNextSuppressionCursor] = useState<
    string | null
  >(null);
  const [suppressionBusy, setSuppressionBusy] = useState(false);
  const [suppressionError, setSuppressionError] = useState("");

  const [companies, setCompanies] = useState<{ id: string; name: string }[]>(
    [],
  );
  const [dialogMode, setDialogMode] = useState<
    | null
    | { kind: "create" }
    | { kind: "edit"; campaign: CampaignView }
    | { kind: "schedule"; campaign: CampaignView }
  >(null);
  const [dialogOpened, setDialogOpened] = useState(0);
  const [saving, setSaving] = useState(false);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const canWrite = actions.permissions.includes("broadcasts:write");
  const canSend = actions.permissions.includes("broadcasts:send");
  const canManage = actions.permissions.includes("broadcasts:manage");
  const canReadCompanies = actions.permissions.includes("customer:read");

  const link = BroadcastsViewState.parse(viewState?.value ?? localState);
  const activeTab = link.tab;
  const activeStatus = link.status;
  const activeCampaignId = link.campaignId;

  function updateView(next: {
    tab?: "campaigns" | "senders" | "suppressions";
    status?: CampaignStatus | undefined;
    campaignId?: string | undefined;
  }) {
    const merged = {
      tab: next.tab ?? activeTab,
      status: next.status === undefined && "status" in next ? undefined : (next.status ?? activeStatus),
      campaignId:
        next.campaignId === undefined && "campaignId" in next
          ? undefined
          : (next.campaignId ?? activeCampaignId),
    };
    const state: Record<string, unknown> = { tab: merged.tab };
    if (merged.status) state["status"] = merged.status;
    if (merged.campaignId) state["campaignId"] = merged.campaignId;
    setLocalState(state);
    viewState?.replace(state);
  }

  const refresh = () => setRevision((v) => v + 1);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "broadcasts") refresh();
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () =>
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, []);

  useEffect(() => {
    if (!canReadCompanies) return;
    let cancelled = false;
    void actions
      .execute("crm.company.list", {})
      .then((value) => {
        if (!cancelled) {
          setCompanies(
            z
              .array(CompanyRecord)
              .parse(value)
              .map((c) => ({ id: c.id, name: c.name })),
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions, canReadCompanies]);

  useEffect(() => {
    if (activeTab !== "campaigns" || activeCampaignId) return;
    let cancelled = false;
    setBusy(true);
    setError("");
    void actions
      .execute("broadcasts.campaign.list", {
        limit: PAGE_SIZE,
        ...(activeStatus ? { status: activeStatus } : {}),
      })
      .then((value) => {
        if (cancelled) return;
        const page = BroadcastCampaignPage.parse(value);
        setCampaigns(page.rows as CampaignView[]);
        setNextCampaignCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeTab, activeStatus, activeCampaignId, revision]);

  useEffect(() => {
    if (activeTab !== "campaigns" || !activeCampaignId) {
      setSelected(null);
      setPreview(null);
      setDeliveries([]);
      setNextDeliveryCursor(null);
      setDetailError("");
      setPendingApproval(null);
      return;
    }
    let cancelled = false;
    setDetailBusy(true);
    setDetailError("");
    setPendingApproval(null);
    void Promise.all([
      actions.execute("broadcasts.campaign.get", { id: activeCampaignId }),
      actions.execute("broadcasts.campaign.previewAudience", {
        campaignId: activeCampaignId,
      }),
      actions.execute("broadcasts.delivery.list", {
        campaignId: activeCampaignId,
        limit: PAGE_SIZE,
      }),
    ])
      .then(([campaignVal, previewVal, deliveriesVal]) => {
        if (cancelled) return;
        setSelected(BroadcastCampaignView.parse(campaignVal));
        setPreview(BroadcastAudiencePreviewView.parse(previewVal));
        const page = BroadcastDeliveryPage.parse(deliveriesVal);
        setDeliveries(page.rows);
        setNextDeliveryCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setDetailError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setDetailBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeTab, activeCampaignId, revision]);

  useEffect(() => {
    if (activeTab !== "senders") return;
    let cancelled = false;
    setSendersBusy(true);
    setSendersError("");
    void actions
      .execute("broadcasts.sender.list", { limit: PAGE_SIZE })
      .then((value) => {
        if (cancelled) return;
        const page = BroadcastSenderPage.parse(value);
        setSenders(page.rows);
        setNextSenderCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setSendersError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setSendersBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeTab, revision]);

  useEffect(() => {
    if (activeTab !== "suppressions") return;
    let cancelled = false;
    setSuppressionBusy(true);
    setSuppressionError("");
    void actions
      .execute("broadcasts.suppression.list", { limit: PAGE_SIZE })
      .then((value) => {
        if (cancelled) return;
        const page = BroadcastSuppressionPage.parse(value);
        setSuppressions(page.rows);
        setNextSuppressionCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setSuppressionError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setSuppressionBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, activeTab, revision]);

  function openDialog(
    mode:
      | { kind: "create" }
      | { kind: "edit"; campaign: CampaignView }
      | { kind: "schedule"; campaign: CampaignView },
  ) {
    setDialogMode(mode);
    setDialogOpened((v) => v + 1);
    dialogRef.current?.showModal();
  }

  function closeDialog(saved: boolean) {
    dialogRef.current?.close();
    setDialogMode(null);
    if (saved) refresh();
  }

  async function handleSend(campaign: CampaignView) {
    if (saving) return;
    const isPolicyRevoked = campaign.status === "paused_policy_revoked";
    const confirmed = confirm
      ? await confirm({
          title: isPolicyRevoked
            ? `Approve remainder of "${campaign.name}" manually?`
            : `Send "${campaign.name}"?`,
          message: isPolicyRevoked
            ? "This campaign was paused because its policy grant or authorization was paused or revoked. Manually approve to resume sending the remaining recipients."
            : "This snapshots eligible contacts and begins sending campaign emails.",
          confirmLabel: isPolicyRevoked
            ? "Approve remainder manually"
            : "Send campaign",
        })
      : true;
    if (!confirmed) return;
    setSaving(true);
    setDetailError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "broadcasts.campaign.send",
        { id: campaign.id, expectedVersion: campaign.version },
        crypto.randomUUID(),
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      refresh();
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handlePause(campaign: CampaignView) {
    if (saving) return;
    setSaving(true);
    setDetailError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "broadcasts.campaign.pause",
        { id: campaign.id, expectedVersion: campaign.version },
        crypto.randomUUID(),
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      refresh();
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleCancel(campaign: CampaignView) {
    if (saving) return;
    const confirmed = confirm
      ? await confirm({
          title: `Cancel "${campaign.name}"?`,
          message:
            "Cancelling stops future sends and blocks any remaining queued deliveries.",
          confirmLabel: "Cancel campaign",
          tone: "danger",
        })
      : true;
    if (!confirmed) return;
    setSaving(true);
    setDetailError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "broadcasts.campaign.cancel",
        { id: campaign.id, expectedVersion: campaign.version },
        crypto.randomUUID(),
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      refresh();
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleRemoveSuppression(email: string) {
    if (saving) return;
    setSaving(true);
    setSuppressionError("");
    try {
      await actions.execute(
        "broadcasts.suppression.remove",
        { email },
        crypto.randomUUID(),
      );
      refresh();
    } catch (cause) {
      setSuppressionError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function loadMoreCampaigns() {
    if (!nextCampaignCursor || busy) return;
    setBusy(true);
    try {
      const page = BroadcastCampaignPage.parse(
        await actions.execute("broadcasts.campaign.list", {
          limit: PAGE_SIZE,
          cursor: nextCampaignCursor,
          ...(activeStatus ? { status: activeStatus } : {}),
        }),
      );
      setCampaigns((prev) => [
        ...prev,
        ...(page.rows as CampaignView[]).filter(
          (r) => !prev.some((p) => p.id === r.id),
        ),
      ]);
      setNextCampaignCursor(page.nextCursor);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function loadMoreDeliveries() {
    if (!nextDeliveryCursor || !activeCampaignId || detailBusy) return;
    setDetailBusy(true);
    try {
      const page = BroadcastDeliveryPage.parse(
        await actions.execute("broadcasts.delivery.list", {
          campaignId: activeCampaignId,
          limit: PAGE_SIZE,
          cursor: nextDeliveryCursor,
        }),
      );
      setDeliveries((prev) => [
        ...prev,
        ...page.rows.filter((r) => !prev.some((p) => p.id === r.id)),
      ]);
      setNextDeliveryCursor(page.nextCursor);
    } catch (cause) {
      setDetailError(errorText(cause));
    } finally {
      setDetailBusy(false);
    }
  }

  async function handleVerifySenderDns(sender: SenderView) {
    if (verifyingSenderId || saving) return;
    setVerifyingSenderId(sender.id);
    setSendersError("");
    try {
      const updated = BroadcastSenderView.parse(
        await actions.execute(
          "broadcasts.sender.verifyDns",
          { id: sender.id, expectedVersion: sender.version },
          crypto.randomUUID(),
        ),
      );
      setSenders((prev) =>
        prev.map((row) => (row.id === updated.id ? updated : row)),
      );
      if (updated.dnsStatus && !updated.dnsStatus.ok) {
        setSendersError(
          `DNS verification failed for ${updated.fromAddress}: ${updated.dnsStatus.errors.join("; ")}`,
        );
      }
      refresh();
    } catch (cause) {
      setSendersError(errorText(cause));
    } finally {
      setVerifyingSenderId(null);
    }
  }

  async function loadMoreSenders() {
    if (!nextSenderCursor || sendersBusy) return;
    setSendersBusy(true);
    try {
      const page = BroadcastSenderPage.parse(
        await actions.execute("broadcasts.sender.list", {
          limit: PAGE_SIZE,
          cursor: nextSenderCursor,
        }),
      );
      setSenders((prev) => [
        ...prev,
        ...page.rows.filter((r) => !prev.some((p) => p.id === r.id)),
      ]);
      setNextSenderCursor(page.nextCursor);
    } catch (cause) {
      setSendersError(errorText(cause));
    } finally {
      setSendersBusy(false);
    }
  }

  async function loadMoreSuppressions() {
    if (!nextSuppressionCursor || suppressionBusy) return;
    setSuppressionBusy(true);
    try {
      const page = BroadcastSuppressionPage.parse(
        await actions.execute("broadcasts.suppression.list", {
          limit: PAGE_SIZE,
          cursor: nextSuppressionCursor,
        }),
      );
      setSuppressions((prev) => [
        ...prev,
        ...page.rows.filter((r) => !prev.some((p) => p.email === r.email)),
      ]);
      setNextSuppressionCursor(page.nextCursor);
    } catch (cause) {
      setSuppressionError(errorText(cause));
    } finally {
      setSuppressionBusy(false);
    }
  }

  const nav = (
    <nav aria-label="Broadcasts views">
      <div className="side-nav-group">
        <p className="side-nav-label">Campaigns</p>
        {(
          [
            [undefined, "All campaigns"],
            ["draft", "Draft"],
            ["scheduled", "Scheduled"],
            ["sending", "Sending"],
            ["paused", "Paused"],
            ["sent", "Sent"],
            ["cancelled", "Cancelled"],
          ] as const
        ).map(([statusValue, label]) => (
          <button
            key={label}
            type="button"
            className="side-nav-item"
            aria-current={
              activeTab === "campaigns" && activeStatus === statusValue
                ? "page"
                : undefined
            }
            onClick={() => {
              updateView({
                tab: "campaigns",
                status: statusValue,
                campaignId: undefined,
              });
              navigation?.close();
            }}
          >
            <Megaphone size={16} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Delivery</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={activeTab === "senders" ? "page" : undefined}
          onClick={() => {
            updateView({
              tab: "senders",
              status: undefined,
              campaignId: undefined,
            });
            navigation?.close();
          }}
        >
          <EnvelopeSimple size={16} aria-hidden="true" />
          <span>Senders</span>
        </button>
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Compliance</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={activeTab === "suppressions" ? "page" : undefined}
          onClick={() => {
            updateView({
              tab: "suppressions",
              status: undefined,
              campaignId: undefined,
            });
            navigation?.close();
          }}
        >
          <Prohibit size={16} aria-hidden="true" />
          <span>Suppressions</span>
        </button>
      </div>
    </nav>
  );

  return (
    <section
      className="module-page broadcasts-page"
      aria-labelledby="broadcasts-title"
    >
      {navigation ? navigation.render(nav) : nav}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="broadcasts-title">
            {activeTab === "senders"
              ? "Senders"
              : activeTab === "suppressions"
                ? "Suppressions"
                : activeStatus
                  ? `${STATUS_LABELS[activeStatus]} campaigns`
                  : "Broadcasts"}
          </h1>
          <span className="count">
            {activeTab === "senders"
              ? `${senders.length}${nextSenderCursor ? "+" : ""}`
              : activeTab === "suppressions"
                ? `${suppressions.length}${nextSuppressionCursor ? "+" : ""}`
                : `${campaigns.length}${nextCampaignCursor ? "+" : ""}`}
          </span>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-busy={busy || sendersBusy || suppressionBusy}
            onClick={() => refresh()}
          >
            Refresh
          </button>
          {activeTab === "campaigns" && canWrite && (
            <button
              type="button"
              className="primary"
              onClick={() => openDialog({ kind: "create" })}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New campaign
            </button>
          )}
        </div>
      </header>
      <p className="view-description">
        Audience email campaigns over workspace contacts, scheduled and leased
        delivery, suppression management, and one-click unsubscribe.
      </p>

      {activeTab === "senders" ? (
        <div className="broadcasts-detail-panel">
          {sendersError && (
            <p className="notice danger" role="alert">
              {sendersError}
            </p>
          )}
          {canManage && (
            <RegisterSenderForm
              actions={actions}
              busy={saving}
              setBusy={setSaving}
              onRegistered={refresh}
              onError={setSendersError}
            />
          )}
          <div className="view-body" aria-busy={sendersBusy}>
            {senders.length > 0 && (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Sender</th>
                    <th className="col-secondary">Provider</th>
                    <th>Status</th>
                    <th>DNS verification</th>
                    {canManage && <th />}
                  </tr>
                </thead>
                <tbody>
                  {senders.map((sender) => {
                    const dns = sender.dnsStatus;
                    const verifying = verifyingSenderId === sender.id;
                    return (
                      <tr key={sender.id}>
                        <td>
                          <div>
                            <strong>{sender.fromAddress}</strong>
                          </div>
                          <div className="muted">
                            {sender.label}
                            {sender.replyTo
                              ? ` · Reply-to ${sender.replyTo}`
                              : ""}
                          </div>
                        </td>
                        <td className="col-secondary">{sender.providerKind}</td>
                        <td>
                          <span
                            className={SENDER_STATUS_BADGE_CLASS[sender.status]}
                          >
                            {SENDER_STATUS_LABELS[sender.status]}
                          </span>
                        </td>
                        <td>
                          {dns ? (
                            <div className="broadcasts-dns-checks">
                              {(
                                [
                                  ["SPF", dns.spf],
                                  ["DKIM", dns.dkim],
                                  ["DMARC", dns.dmarc],
                                  ["MX", dns.mx],
                                ] as const
                              ).map(([name, check]) => (
                                <span
                                  key={name}
                                  className={
                                    check.ok ? "badge success" : "badge danger"
                                  }
                                  title={check.detail ?? undefined}
                                >
                                  {name}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="muted">Not verified yet</span>
                          )}
                          {dns && !dns.ok && dns.errors.length > 0 && (
                            <div className="muted broadcasts-dns-errors">
                              {dns.errors.join(" · ")}
                            </div>
                          )}
                        </td>
                        {canManage && (
                          <td className="broadcasts-num">
                            <button
                              type="button"
                              className={
                                sender.status === "active" ? "quiet" : "primary"
                              }
                              disabled={verifying || saving}
                              onClick={() => void handleVerifySenderDns(sender)}
                            >
                              <CheckCircle size={14} aria-hidden="true" />
                              {verifying ? "Verifying…" : "Verify DNS"}
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {!sendersBusy && senders.length === 0 && (
              <div className="empty-state">
                <EnvelopeSimple size={20} aria-hidden="true" />
                <h2>No registered senders</h2>
                <p>
                  Register a dedicated sending subdomain address and run DNS
                  verification before sending campaigns.
                </p>
              </div>
            )}
          </div>
          {nextSenderCursor && (
            <div className="view-footer">
              <button
                type="button"
                className="quiet"
                disabled={sendersBusy}
                onClick={() => void loadMoreSenders()}
              >
                Load more
              </button>
            </div>
          )}
        </div>
      ) : activeTab === "suppressions" ? (
        <div className="broadcasts-detail-panel">
          {suppressionError && (
            <p className="notice danger" role="alert">
              {suppressionError}
            </p>
          )}
          {canManage && (
            <AddSuppressionForm
              actions={actions}
              busy={saving}
              setBusy={setSaving}
              onAdded={refresh}
              onError={setSuppressionError}
            />
          )}
          <div className="view-body" aria-busy={suppressionBusy}>
            {suppressions.length > 0 && (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Reason</th>
                    <th className="col-secondary">Source</th>
                    <th className="col-secondary">Updated</th>
                    {canManage && <th />}
                  </tr>
                </thead>
                <tbody>
                  {suppressions.map((row) => (
                    <tr key={row.email}>
                      <td>{row.email}</td>
                      <td>
                        <span className="badge">{row.reason}</span>
                      </td>
                      <td className="col-secondary">{row.source ?? "—"}</td>
                      <td className="col-secondary">
                        {formatDateTime(row.updatedAt)}
                      </td>
                      {canManage && (
                        <td className="broadcasts-num">
                          <button
                            type="button"
                            className="quiet danger"
                            disabled={saving}
                            onClick={() => void handleRemoveSuppression(row.email)}
                          >
                            <Trash size={14} aria-hidden="true" />
                            Remove
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!suppressionBusy && suppressions.length === 0 && (
              <div className="empty-state">
                <Prohibit size={20} aria-hidden="true" />
                <h2>No suppressed addresses</h2>
                <p>
                  Unsubscribed, bounced, or manually suppressed addresses appear
                  here.
                </p>
              </div>
            )}
          </div>
          {nextSuppressionCursor && (
            <div className="view-footer">
              <button
                type="button"
                className="quiet"
                disabled={suppressionBusy}
                onClick={() => void loadMoreSuppressions()}
              >
                Load more
              </button>
            </div>
          )}
        </div>
      ) : activeCampaignId ? (
        <div className="broadcasts-detail-panel">
          <div>
            <button
              type="button"
              className="quiet"
              onClick={() => updateView({ campaignId: undefined })}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              Back to campaigns
            </button>
          </div>
          {detailError && (
            <p className="notice danger" role="alert">
              {detailError}
            </p>
          )}
          {pendingApproval && (
            <div className="notice warn" role="status">
              <span>
                {pendingApproval.message}{" "}
                <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
              </span>
            </div>
          )}
          {detailBusy && !selected && (
            <p role="status" className="module-status">
              Loading campaign…
            </p>
          )}
          {selected && (
            <>
              <div className="broadcasts-detail-header">
                <div className="broadcasts-detail-title">
                  <h2>{selected.name}</h2>
                  <span className={STATUS_BADGE_CLASS[selected.status]}>
                    {STATUS_LABELS[selected.status]}
                  </span>
                </div>
                <div className="broadcasts-detail-actions">
                  {canWrite && selected.status === "draft" && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() =>
                          openDialog({ kind: "edit", campaign: selected })
                        }
                      >
                        <PencilSimple size={14} aria-hidden="true" />
                        Edit
                      </button>
                    )}
                  {canSend &&
                    (selected.status === "draft" ||
                      selected.status === "scheduled") && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() =>
                          openDialog({ kind: "schedule", campaign: selected })
                        }
                      >
                        <Clock size={14} aria-hidden="true" />
                        Schedule
                      </button>
                    )}
                  {canSend &&
                    (selected.status === "draft" ||
                      selected.status === "scheduled" ||
                      selected.status === "paused" ||
                      selected.status === "paused_policy_revoked") && (
                      <button
                        type="button"
                        className="primary"
                        disabled={saving}
                        onClick={() => void handleSend(selected)}
                      >
                        <PaperPlaneTilt size={14} aria-hidden="true" />
                        {selected.status === "paused_policy_revoked"
                          ? "Approve remainder manually"
                          : selected.status === "paused"
                            ? "Resume send"
                            : "Send now"}
                      </button>
                    )}
                  {canSend &&
                    (selected.status === "sending" ||
                      selected.status === "scheduled") && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() => void handlePause(selected)}
                      >
                        <Pause size={14} aria-hidden="true" />
                        Pause
                      </button>
                    )}
                  {canSend &&
                    selected.status !== "sent" &&
                    selected.status !== "cancelled" && (
                      <button
                        type="button"
                        className="quiet danger"
                        disabled={saving}
                        onClick={() => void handleCancel(selected)}
                      >
                        <Prohibit size={14} aria-hidden="true" />
                        Cancel
                      </button>
                    )}
                </div>
              </div>

              {selected.status === "paused_policy_revoked" && (
                <p className="notice warn" role="status">
                  This campaign was paused because its trust grant or policy
                  authorization was paused or revoked. Review the remaining
                  recipients and click &ldquo;Approve remainder manually&rdquo;
                  to continue sending.
                </p>
              )}

              <div className="broadcasts-section">
                <dl className="record-properties">
                  <dt>Subject</dt>
                  <dd>{selected.subject}</dd>
                  <dt>From</dt>
                  <dd>
                    {selected.fromName ? `${selected.fromName} ` : ""}
                    {selected.fromEmail ?? (
                      <span className="muted">Workspace default</span>
                    )}
                  </dd>
                  <dt>Reply-to</dt>
                  <dd>
                    {selected.replyToEmail ?? (
                      <span className="muted">Workspace default</span>
                    )}
                  </dd>
                  <dt>Scheduled at</dt>
                  <dd>
                    {selected.scheduledAt
                      ? formatDateTime(selected.scheduledAt)
                      : "—"}
                  </dd>
                  <dt>Version</dt>
                  <dd>{selected.version}</dd>
                </dl>
                <pre className="broadcasts-body-preview">
                  {selected.bodyMarkdown}
                </pre>
              </div>

              {preview && (
                <div className="broadcasts-section">
                  <h3>
                    <Users size={16} aria-hidden="true" /> Audience preview
                  </h3>
                  <div className="broadcasts-audience-grid">
                    <div className="broadcasts-metric">
                      <span className="broadcasts-metric-label">
                        Matching contacts
                      </span>
                      <span className="broadcasts-metric-value">
                        {preview.totalContacts}
                      </span>
                    </div>
                    <div className="broadcasts-metric">
                      <span className="broadcasts-metric-label">Sendable</span>
                      <span className="broadcasts-metric-value">
                        {preview.sendableCount}
                      </span>
                    </div>
                    <div className="broadcasts-metric">
                      <span className="broadcasts-metric-label">
                        Suppressed
                      </span>
                      <span className="broadcasts-metric-value">
                        {preview.suppressedCount}
                      </span>
                    </div>
                    <div className="broadcasts-metric">
                      <span className="broadcasts-metric-label">Opted out</span>
                      <span className="broadcasts-metric-value">
                        {preview.optOutCount}
                      </span>
                    </div>
                    <div className="broadcasts-metric">
                      <span className="broadcasts-metric-label">
                        Missing email
                      </span>
                      <span className="broadcasts-metric-value">
                        {preview.missingEmailCount}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              <div className="broadcasts-section">
                <h3>
                  Deliveries ({selected.sentCount} sent / {selected.queuedCount}{" "}
                  queued / {selected.failedCount + selected.rejectedCount + selected.blockedCount} failed or blocked)
                </h3>
                {deliveries.length === 0 ? (
                  <p className="muted">No deliveries queued yet.</p>
                ) : (
                  <table className="list-table">
                    <thead>
                      <tr>
                        <th>Email</th>
                        <th>Status</th>
                        <th className="broadcasts-num">Attempts</th>
                        <th className="col-secondary">Error</th>
                        <th className="col-secondary">Sent at</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deliveries.map((d) => (
                        <tr key={d.id}>
                          <td>{d.email}</td>
                          <td>
                            <span className="badge">{d.status}</span>
                          </td>
                          <td className="broadcasts-num">{d.attempts}</td>
                          <td className="col-secondary">
                            {d.errorCode ?? "—"}
                          </td>
                          <td className="col-secondary">
                            {d.sentAt ? formatDateTime(d.sentAt) : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {nextDeliveryCursor && (
                  <div className="view-footer">
                    <button
                      type="button"
                      className="quiet"
                      disabled={detailBusy}
                      onClick={() => void loadMoreDeliveries()}
                    >
                      Load more deliveries
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          {error && (
            <p className="notice danger" role="alert">
              {error}
            </p>
          )}
          <div className="view-body" aria-busy={busy}>
            {campaigns.length > 0 && (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Campaign</th>
                    <th>Status</th>
                    <th className="col-secondary">Subject</th>
                    <th className="broadcasts-num">Recipients</th>
                    <th className="broadcasts-num">Sent</th>
                    <th className="col-secondary">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {campaigns.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => updateView({ campaignId: row.id })}
                        >
                          {row.name}
                        </button>
                      </td>
                      <td>
                        <span className={STATUS_BADGE_CLASS[row.status]}>
                          {STATUS_LABELS[row.status]}
                        </span>
                      </td>
                      <td className="col-secondary">{row.subject}</td>
                      <td className="broadcasts-num">{row.recipientCount}</td>
                      <td className="broadcasts-num">{row.sentCount}</td>
                      <td className="col-secondary">
                        {formatDateTime(row.updatedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!busy && campaigns.length === 0 && (
              <div className="empty-state">
                <Megaphone size={20} aria-hidden="true" />
                <h2>No campaigns yet</h2>
                <p>
                  {canWrite
                    ? "Create a draft broadcast campaign to preview your audience and send updates."
                    : "Campaigns created by an editor or owner appear here."}
                </p>
              </div>
            )}
          </div>
          {nextCampaignCursor && (
            <div className="view-footer">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => void loadMoreCampaigns()}
              >
                Load more
              </button>
            </div>
          )}
        </>
      )}

      <Dialog
        ref={dialogRef}
        className="broadcasts-dialog"
        aria-label={
          dialogMode?.kind === "create"
            ? "New campaign"
            : dialogMode?.kind === "edit"
              ? "Edit campaign"
              : "Schedule campaign"
        }
        onCancel={(e) => {
          if (saving) e.preventDefault();
        }}
      >
        {(dialogMode?.kind === "create" || dialogMode?.kind === "edit") && (
          <CampaignForm
            key={dialogOpened}
            actions={actions}
            companies={companies}
            campaign={dialogMode.kind === "edit" ? dialogMode.campaign : null}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
        {dialogMode?.kind === "schedule" && (
          <ScheduleCampaignForm
            key={dialogOpened}
            actions={actions}
            campaign={dialogMode.campaign}
            busy={saving}
            setBusy={setSaving}
            onDone={closeDialog}
          />
        )}
      </Dialog>
    </section>
  );
}

function CampaignForm({
  actions,
  companies,
  campaign,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  companies: readonly { id: string; name: string }[];
  campaign: CampaignView | null;
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [name, setName] = useState(campaign?.name ?? "");
  const [subject, setSubject] = useState(campaign?.subject ?? "");
  const [bodyMarkdown, setBodyMarkdown] = useState(
    campaign?.bodyMarkdown ?? "",
  );
  const [fromName, setFromName] = useState(campaign?.fromName ?? "");
  const [fromEmail, setFromEmail] = useState(campaign?.fromEmail ?? "");
  const [companyId, setCompanyId] = useState(
    campaign?.audienceFilter.companyIds?.[0] ?? "",
  );
  const [requireEmailOptIn, setRequireEmailOptIn] = useState(
    campaign?.audienceFilter.requireEmailOptIn ?? false,
  );
  const [error, setError] = useState("");
  const [retryKey] = useState(() => crypto.randomUUID());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const audienceFilter = {
        ...(companyId ? { companyIds: [companyId] } : {}),
        ...(requireEmailOptIn ? { requireEmailOptIn: true } : {}),
      };
      if (campaign) {
        await actions.execute(
          "broadcasts.campaign.update",
          {
            id: campaign.id,
            expectedVersion: campaign.version,
            name: name.trim(),
            subject: subject.trim(),
            bodyMarkdown: bodyMarkdown.trim(),
            fromName: fromName.trim() || null,
            fromEmail: fromEmail.trim() || null,
            audienceFilter,
          },
          retryKey,
        );
      } else {
        await actions.execute(
          "broadcasts.campaign.create",
          {
            name: name.trim(),
            subject: subject.trim(),
            bodyMarkdown: bodyMarkdown.trim(),
            ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
            ...(fromEmail.trim() ? { fromEmail: fromEmail.trim() } : {}),
            audienceFilter,
          },
          retryKey,
        );
      }
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>{campaign ? "Edit campaign" : "New campaign"}</h2>
      <div className="record-fields">
        <label>
          Name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy}
            required
          />
        </label>
        <label>
          Subject
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            disabled={busy}
            required
          />
        </label>
        <label>
          From name (optional)
          <input
            value={fromName}
            onChange={(e) => setFromName(e.target.value)}
            disabled={busy}
          />
        </label>
        <label>
          From email (optional)
          <input
            type="email"
            value={fromEmail}
            onChange={(e) => setFromEmail(e.target.value)}
            disabled={busy}
          />
        </label>
        {companies.length > 0 && (
          <label>
            Filter by company (optional)
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              disabled={busy}
            >
              <option value="">All workspace contacts</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={requireEmailOptIn}
            onChange={(e) => setRequireEmailOptIn(e.target.checked)}
            disabled={busy}
          />
          <span>Require explicit email opt-in</span>
        </label>
        <label>
          Message body (Markdown)
          <textarea
            rows={6}
            value={bodyMarkdown}
            onChange={(e) => setBodyMarkdown(e.target.value)}
            disabled={busy}
            required
          />
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : campaign ? "Save changes" : "Create draft"}
        </button>
      </div>
    </form>
  );
}

function ScheduleCampaignForm({
  actions,
  campaign,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  campaign: CampaignView;
  busy: boolean;
  setBusy(busy: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [scheduledAt, setScheduledAt] = useState(
    campaign.scheduledAt ??
      new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 16),
  );
  const [error, setError] = useState("");
  const [pendingApproval, setPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);
  const [retryKey] = useState(() => crypto.randomUUID());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const parsed = new Date(scheduledAt);
    if (Number.isNaN(parsed.getTime())) {
      setError("Enter a valid date and time.");
      return;
    }
    setBusy(true);
    setError("");
    setPendingApproval(null);
    try {
      const result = await actions.execute(
        "broadcasts.campaign.schedule",
        {
          id: campaign.id,
          scheduledAt: parsed.toISOString(),
          expectedVersion: campaign.version,
        },
        retryKey,
      );
      const pending = parsePendingApprovalOutcome(result);
      if (pending) {
        setPendingApproval(pending);
        return;
      }
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>Schedule {campaign.name}</h2>
      <div className="record-fields">
        <label>
          Scheduled send time
          <input
            type="datetime-local"
            value={scheduledAt.slice(0, 16)}
            onChange={(e) => setScheduledAt(e.target.value)}
            disabled={busy}
            required
          />
        </label>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {pendingApproval && (
        <div className="notice warn" role="status">
          <span>
            {pendingApproval.message}{" "}
            <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
          </span>
        </div>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Scheduling…" : "Schedule"}
        </button>
      </div>
    </form>
  );
}

function RegisterSenderForm({
  actions,
  busy,
  setBusy,
  onRegistered,
  onError,
}: {
  actions: ActionClient;
  busy: boolean;
  setBusy(busy: boolean): void;
  onRegistered(): void;
  onError(message: string): void;
}) {
  const [fromAddress, setFromAddress] = useState("");
  const [label, setLabel] = useState("");
  const [providerKind, setProviderKind] = useState<ProviderKind>("resend");
  const [replyTo, setReplyTo] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !fromAddress.trim() || !label.trim()) return;
    setBusy(true);
    onError("");
    try {
      await actions.execute(
        "broadcasts.sender.register",
        {
          senderKey: deriveSenderKey(fromAddress),
          label: label.trim(),
          providerKind,
          fromAddress: fromAddress.trim(),
          ...(replyTo.trim() ? { replyTo: replyTo.trim() } : {}),
        },
        crypto.randomUUID(),
      );
      setFromAddress("");
      setLabel("");
      setReplyTo("");
      onRegistered();
    } catch (cause) {
      onError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="broadcasts-inline-form" onSubmit={(e) => void submit(e)}>
      <label>
        From address (subdomain)
        <input
          type="email"
          value={fromAddress}
          onChange={(e) => setFromAddress(e.target.value)}
          placeholder="news@updates.example.com"
          disabled={busy}
          required
        />
      </label>
      <label>
        Label
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Daily Briefs"
          disabled={busy}
          required
        />
      </label>
      <label>
        Provider
        <select
          value={providerKind}
          onChange={(e) => setProviderKind(e.target.value as ProviderKind)}
          disabled={busy}
        >
          <option value="resend">Resend</option>
          <option value="postmark">Postmark</option>
          <option value="ses">Amazon SES</option>
          <option value="custom">Custom</option>
        </select>
      </label>
      <label>
        Reply-to (optional)
        <input
          type="email"
          value={replyTo}
          onChange={(e) => setReplyTo(e.target.value)}
          placeholder="hello@example.com"
          disabled={busy}
        />
      </label>
      <button type="submit" className="primary" disabled={busy}>
        Register sender
      </button>
    </form>
  );
}

function AddSuppressionForm({
  actions,
  busy,
  setBusy,
  onAdded,
  onError,
}: {
  actions: ActionClient;
  busy: boolean;
  setBusy(busy: boolean): void;
  onAdded(): void;
  onError(message: string): void;
}) {
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState<SuppressionReason>("manual");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !email.trim()) return;
    setBusy(true);
    onError("");
    try {
      await actions.execute(
        "broadcasts.suppression.add",
        {
          email: email.trim(),
          reason,
        },
        crypto.randomUUID(),
      );
      setEmail("");
      onAdded();
    } catch (cause) {
      onError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="broadcasts-inline-form" onSubmit={(e) => void submit(e)}>
      <label>
        Email
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="person@example.com"
          disabled={busy}
          required
        />
      </label>
      <label>
        Reason
        <select
          value={reason}
          onChange={(e) => setReason(e.target.value as SuppressionReason)}
          disabled={busy}
        >
          <option value="manual">Manual</option>
          <option value="unsubscribe">Unsubscribe</option>
          <option value="hard_bounce">Hard bounce</option>
          <option value="complaint">Complaint</option>
        </select>
      </label>
      <button type="submit" className="primary" disabled={busy}>
        Add suppression
      </button>
    </form>
  );
}

export const webModule: WebModule = {
  manifest,
  title: "Broadcasts",
  description:
    "Audience email campaigns, scheduled delivery, suppression lists, and one-click unsubscribe.",
  icon: Megaphone,
  layout: "workspace",
  component: BroadcastsPage,
};
