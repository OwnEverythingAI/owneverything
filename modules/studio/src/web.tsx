import "./studio.css";
import { BookOpen } from "@phosphor-icons/react/BookOpen";
import { CalendarDots } from "@phosphor-icons/react/CalendarDots";
import { CaretLeft } from "@phosphor-icons/react/CaretLeft";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Kanban } from "@phosphor-icons/react/Kanban";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { LinkSimple } from "@phosphor-icons/react/LinkSimple";
import { Megaphone } from "@phosphor-icons/react/Megaphone";
import { NotePencil } from "@phosphor-icons/react/NotePencil";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { PlugsConnected } from "@phosphor-icons/react/PlugsConnected";
import { Plus } from "@phosphor-icons/react/Plus";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import { X } from "@phosphor-icons/react/X";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CaptureFormRecord,
  ListMemoryEntriesResult,
  ListStudioCalendarResult,
  ListStudioCampaignsResult,
  ListStudioDraftsResult,
  ListStudioLearningsResult,
  ListStudioUtmLinksResult,
  MemoryEntryKind,
  MemoryScopeKind,
  StudioCampaignRecord,
  StudioCampaignStatus,
  StudioChannel,
  StudioConfigResult,
  StudioDraftRecord,
  StudioDraftStatus,
  StudioExportFormat,
  StudioFormat,
  StudioLearningPromotionRecord,
  StudioPromotionStatus,
  StudioPublicationRecord,
  StudioUtmDestinationType,
  type MemoryEntry,
  type StudioMemoryRefInput,
  type StudioUtmLinkRecord,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  formatDay,
  isUnavailable,
  type ActionClient,
  type ModulePageProps,
  type RecordPageProps,
  type WebModule,
} from "@owneverything/core/web";
import { exportDraft } from "./export.ts";
import { manifest } from "./index.ts";
import { assembleUtmUrl } from "./utm-shared.ts";
import {
  ConnectionsView,
  DraftMediaAndPublishPanel,
  PublicationRecordView,
  PublicationsView,
} from "./web-publishing.tsx";

type ViewKey =
  | "calendar"
  | "drafts"
  | "publications"
  | "connections"
  | "campaigns"
  | "utm"
  | "learnings";
type CalendarMode = "month" | "week";

const StudioView = z.object({
  view: z
    .enum([
      "calendar",
      "drafts",
      "publications",
      "connections",
      "campaigns",
      "utm",
      "learnings",
    ])
    .catch("calendar"),
});

const CHANNEL_LABELS: Record<StudioChannel, string> = {
  linkedin: "LinkedIn",
  x: "X",
  shorts_script: "Shorts Script",
  reddit: "Reddit",
  newsletter: "Newsletter",
  blog: "Blog",
  community: "Community",
  custom: "Custom",
};

const FORMAT_LABELS: Record<StudioFormat, string> = {
  post: "Post",
  thread: "Thread",
  article: "Article",
  newsletter_excerpt: "Newsletter excerpt",
  script: "Script",
  custom: "Custom",
};

const STATUS_LABELS: Record<StudioDraftStatus, string> = {
  idea: "Idea",
  draft: "Draft",
  scheduled: "Scheduled",
  ready_for_export: "Ready for export",
  exported: "Exported",
  archived: "Archived",
};

const PROMOTION_STATUS_LABELS: Record<StudioPromotionStatus, string> = {
  proposed: "Proposed",
  promoted: "Promoted",
  rejected: "Rejected",
};

const BOARD_STATUSES: readonly StudioDraftStatus[] = [
  "idea",
  "draft",
  "scheduled",
  "ready_for_export",
  "exported",
];

const WEEKDAY_HEADINGS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const VIEW_META: Record<
  ViewKey,
  { label: string; title: string; icon: typeof CalendarDots; description: string }
> = {
  calendar: {
    label: "Calendar",
    title: "Editorial calendar",
    icon: CalendarDots,
    description:
      "Plan multi-channel content schedules and assign dates to backlog drafts.",
  },
  drafts: {
    label: "Drafts & Export",
    title: "Multi-channel drafts",
    icon: Kanban,
    description:
      "Draft memory-grounded content, attach media, preview channel formatting, and prepare publications.",
  },
  publications: {
    label: "Publications",
    title: "Publishing queue",
    icon: PaperPlaneTilt,
    description:
      "Review frozen publication snapshots, monitor approval-gated delivery, and resolve uncertain outcomes.",
  },
  connections: {
    label: "Connections",
    title: "Publisher connections",
    icon: PlugsConnected,
    description:
      "Connect owner-managed publisher adapters, discover channels, and promote destinations from Dry Run to Live.",
  },
  campaigns: {
    label: "Campaigns",
    title: "Campaigns",
    icon: Megaphone,
    description:
      "Organize content drops, goals, and default UTM campaign tags.",
  },
  utm: {
    label: "UTM Builder",
    title: "UTM links",
    icon: LinkSimple,
    description:
      "Build normalized tracking links for active Capture forms or verified HTTPS landing pages.",
  },
  learnings: {
    label: "Learnings",
    title: "Memory learning proposals",
    icon: Lightbulb,
    description:
      "Review agent and team learnings before deliberately promoting them into Business Memory.",
  },
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDay(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseIsoDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1);
}

function shiftIsoDay(day: string, deltaDays: number): string {
  const dt = parseIsoDay(day);
  dt.setDate(dt.getDate() + deltaDays);
  return toIsoDay(dt);
}

function startOfWeekMonday(day: string): string {
  const dt = parseIsoDay(day);
  const weekday = (dt.getDay() + 6) % 7;
  dt.setDate(dt.getDate() - weekday);
  return toIsoDay(dt);
}

function monthGridDays(anchorDay: string): string[] {
  const firstOfMonth = `${anchorDay.slice(0, 7)}-01`;
  const gridStart = startOfWeekMonday(firstOfMonth);
  return Array.from({ length: 42 }, (_, idx) => shiftIsoDay(gridStart, idx));
}

function weekGridDays(anchorDay: string): string[] {
  const weekStart = startOfWeekMonday(anchorDay);
  return Array.from({ length: 7 }, (_, idx) => shiftIsoDay(weekStart, idx));
}

function dayInTimeZone(isoTimestamp: string, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(isoTimestamp));
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fallback to UTC day below
  }
  return isoTimestamp.slice(0, 10);
}

function toLocalDateTimeInput(isoTimestamp: string | null): string {
  if (!isoTimestamp) return "";
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

function fromLocalDateTimeInput(localValue: string): string | null {
  const trimmed = localValue.trim();
  if (!trimmed) return null;
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function downloadTextFile(filename: string, mimeType: string, content: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function ChannelBadge({ channel }: { channel: StudioChannel }) {
  return (
    <span className={`studio-channel-badge studio-channel-${channel}`}>
      <span className="studio-channel-dot" aria-hidden="true" />
      <span>{CHANNEL_LABELS[channel]}</span>
    </span>
  );
}

function StudioPage(props: ModulePageProps) {
  if (!props.actions) {
    return (
      <section className="module-page" aria-labelledby="studio-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="studio-title">Studio</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <Megaphone size={20} aria-hidden="true" />
            <h2>Sign in to use Content Studio</h2>
            <p>
              This preview contains no campaign, draft, UTM, or learning data.
            </p>
          </div>
        </div>
      </section>
    );
  }
  return <LiveStudio {...props} actions={props.actions} />;
}

function LiveStudio({
  actions,
  records,
  confirm,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<Record<string, unknown>>({});
  const parsedView = StudioView.parse(viewState?.value ?? localView);
  const view = parsedView.view;
  const meta = VIEW_META[view];

  const canRead = actions.permissions.includes("studio:read");
  const canWrite = actions.permissions.includes("studio:write");
  const canPublish = actions.permissions.includes("studio:publish");
  const canManage = actions.permissions.includes("studio:manage");
  const canPromote =
    actions.permissions.includes("studio:promote") &&
    actions.permissions.includes("memory:write");
  const canReadMemory = actions.permissions.includes("memory:read");
  const canReadCapture = actions.permissions.includes("capture:read");

  const [studioConfig, setStudioConfig] = useState<StudioConfigResult | null>(
    null,
  );

  const [today, setToday] = useState("2026-12-13");
  useEffect(() => setToday(toIsoDay(new Date())), []);
  const [calendarMode, setCalendarMode] = useState<CalendarMode>("month");
  const [calendarAnchor, setCalendarAnchor] = useState(() =>
    toIsoDay(new Date()),
  );
  const [channelFilter, setChannelFilter] = useState<StudioChannel | "all">(
    "all",
  );
  const [statusFilter, setStatusFilter] = useState<StudioDraftStatus | "all">(
    "all",
  );

  const [campaigns, setCampaigns] = useState<StudioCampaignRecord[]>([]);
  const [drafts, setDrafts] = useState<StudioDraftRecord[]>([]);
  const [calendarScheduled, setCalendarScheduled] = useState<
    StudioDraftRecord[]
  >([]);
  const [calendarUnscheduled, setCalendarUnscheduled] = useState<
    StudioDraftRecord[]
  >([]);
  const [utmLinks, setUtmLinks] = useState<StudioUtmLinkRecord[]>([]);
  const [learnings, setLearnings] = useState<StudioLearningPromotionRecord[]>(
    [],
  );
  const [captureForms, setCaptureForms] = useState<CaptureFormRecord[]>([]);
  const [memoryEntries, setMemoryEntries] = useState<MemoryEntry[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusNotice, setStatusNotice] = useState("");
  const [revision, setRevision] = useState(0);

  const [editingDraft, setEditingDraft] = useState<{
    draft: StudioDraftRecord | null;
    defaultDay?: string | undefined;
    opened: number;
  }>({ draft: null, opened: 0 });
  const draftDialogRef = useRef<HTMLDialogElement>(null);

  const [editingCampaign, setEditingCampaign] = useState<{
    campaign: StudioCampaignRecord | null;
    opened: number;
  }>({ campaign: null, opened: 0 });
  const campaignDialogRef = useRef<HTMLDialogElement>(null);

  const [editingUtm, setEditingUtm] = useState<{
    link: StudioUtmLinkRecord | null;
    opened: number;
  }>({ link: null, opened: 0 });
  const utmDialogRef = useRef<HTMLDialogElement>(null);

  const [proposingLearning, setProposingLearning] = useState(0);
  const learningDialogRef = useRef<HTMLDialogElement>(null);

  const [dialogBusy, setDialogBusy] = useState(false);

  const calendarDays = useMemo(
    () =>
      calendarMode === "month"
        ? monthGridDays(calendarAnchor)
        : weekGridDays(calendarAnchor),
    [calendarMode, calendarAnchor],
  );

  function selectView(next: ViewKey) {
    const state = next === "calendar" ? {} : { view: next };
    setLocalView(state);
    viewState?.replace(state);
    navigation?.close();
  }

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    setBusy(true);
    setError("");

    const load = async () => {
      try {
        const [campRes, utmRes, cfgRes] = await Promise.all([
          actions.execute("studio.campaign.list", { limit: 100 }),
          actions.execute("studio.utmLink.list", { limit: 100 }),
          actions.execute("studio.config.get", {}).catch(() => null),
        ]);
        if (cancelled) return;
        setCampaigns(ListStudioCampaignsResult.parse(campRes).rows);
        setUtmLinks(ListStudioUtmLinksResult.parse(utmRes).rows);
        if (cfgRes) {
          setStudioConfig(StudioConfigResult.parse(cfgRes));
        }

        if (view === "calendar") {
          const firstDay = calendarDays[0] ?? today;
          const lastDay = shiftIsoDay(calendarDays.at(-1) ?? today, 1);
          const startAt = new Date(`${firstDay}T00:00:00.000Z`).toISOString();
          const endAt = new Date(`${lastDay}T00:00:00.000Z`).toISOString();
          const calRes = ListStudioCalendarResult.parse(
            await actions.execute("studio.calendar.list", {
              startAt,
              endAt,
              ...(channelFilter !== "all" ? { channel: channelFilter } : {}),
              ...(statusFilter !== "all" ? { status: statusFilter } : {}),
              includeUnscheduled: true,
            }),
          );
          if (!cancelled) {
            setCalendarScheduled(calRes.scheduled);
            setCalendarUnscheduled(calRes.unscheduled);
          }
        } else if (view === "drafts") {
          const draftRes = ListStudioDraftsResult.parse(
            await actions.execute("studio.draft.list", {
              ...(channelFilter !== "all" ? { channel: channelFilter } : {}),
              ...(statusFilter !== "all" ? { status: statusFilter } : {}),
              limit: 100,
            }),
          );
          if (!cancelled) {
            setDrafts(draftRes.rows);
          }
        } else if (view === "learnings") {
          const learnRes = ListStudioLearningsResult.parse(
            await actions.execute("studio.learning.list", { limit: 100 }),
          );
          if (!cancelled) {
            setLearnings(learnRes.rows);
          }
        }

        if (canReadCapture && (view === "utm" || view === "drafts")) {
          const formsRes = await actions
            .execute("capture.form.list", { status: "active", limit: 100 })
            .catch(() => null);
          if (!cancelled && formsRes) {
            setCaptureForms(z.array(CaptureFormRecord).parse(formsRes));
          }
        }

        if (canReadMemory && view === "drafts") {
          const memRes = await actions
            .execute("memory.entry.list", { status: "active", limit: 50 })
            .catch(() => null);
          if (!cancelled && memRes) {
            setMemoryEntries(ListMemoryEntriesResult.parse(memRes).rows);
          }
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
  }, [
    actions,
    canRead,
    canReadCapture,
    canReadMemory,
    view,
    calendarDays,
    today,
    channelFilter,
    statusFilter,
    revision,
    records?.revision,
  ]);

  if (!canRead) {
    return (
      <section className="module-page" aria-labelledby="studio-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="studio-title">Studio</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <Megaphone size={20} aria-hidden="true" />
            <h2>No studio access</h2>
            <p>
              Your role does not include studio access. A workspace owner can
              change it.
            </p>
          </div>
        </div>
      </section>
    );
  }

  function openDraftEditor(draft: StudioDraftRecord | null, defaultDay?: string) {
    setEditingDraft((prev) => ({
      draft,
      defaultDay,
      opened: prev.opened + 1,
    }));
    draftDialogRef.current?.showModal();
  }

  function openCampaignEditor(campaign: StudioCampaignRecord | null) {
    setEditingCampaign((prev) => ({ campaign, opened: prev.opened + 1 }));
    campaignDialogRef.current?.showModal();
  }

  function openUtmEditor(link: StudioUtmLinkRecord | null) {
    setEditingUtm((prev) => ({ link, opened: prev.opened + 1 }));
    utmDialogRef.current?.showModal();
  }

  async function transitionDraftStatus(
    draft: StudioDraftRecord,
    nextStatus: StudioDraftStatus,
  ) {
    setError("");
    try {
      await actions.execute(
        "studio.draft.update",
        {
          id: draft.id,
          expectedVersion: draft.version,
          status: nextStatus,
        },
        crypto.randomUUID(),
      );
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function deleteUtmLink(link: StudioUtmLinkRecord) {
    if (
      !(await confirm?.({
        title: "Delete UTM link",
        message: `Delete "${link.label}"? Any linked drafts will keep their content without this UTM link.`,
        confirmLabel: "Delete",
        tone: "danger",
      }))
    ) {
      return;
    }
    setError("");
    try {
      await actions.execute(
        "studio.utmLink.delete",
        { id: link.id, expectedVersion: link.version },
        crypto.randomUUID(),
      );
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function promoteLearning(item: StudioLearningPromotionRecord) {
    if (
      !(await confirm?.({
        title: "Promote learning to Business Memory",
        message: `Create an active ${item.kind} memory entry from "${item.title}"?`,
        confirmLabel: "Promote to Memory",
      }))
    ) {
      return;
    }
    setError("");
    try {
      await actions.execute(
        "studio.learning.promote",
        {
          promotionId: item.id,
          expectedVersion: item.version,
        },
        crypto.randomUUID(),
      );
      setStatusNotice(`Promoted "${item.title}" to Business Memory.`);
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function rejectLearning(item: StudioLearningPromotionRecord) {
    if (
      !(await confirm?.({
        title: "Reject learning proposal",
        message: `Reject "${item.title}" without writing to Business Memory?`,
        confirmLabel: "Reject",
        tone: "danger",
      }))
    ) {
      return;
    }
    setError("");
    try {
      await actions.execute(
        "studio.learning.reject",
        {
          id: item.id,
          expectedVersion: item.version,
        },
        crypto.randomUUID(),
      );
      setStatusNotice(`Rejected "${item.title}".`);
      setRevision((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    }
  }

  const nav = (
    <nav aria-label="Studio views">
      <div className="side-nav-group">
        <p className="side-nav-label">Content Studio</p>
        {(
          [
            "calendar",
            "drafts",
            "publications",
            "connections",
            "campaigns",
            "utm",
            "learnings",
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
      className="module-page studio-page"
      aria-labelledby="studio-title"
    >
      {navigation ? navigation.render(nav) : nav}

      <header className="view-header">
        <div className="view-header-title">
          <h1 id="studio-title">{meta.title}</h1>
          {view === "calendar" && (
            <div className="studio-calendar-nav">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous period"
                onClick={() =>
                  setCalendarAnchor((day) =>
                    shiftIsoDay(day, calendarMode === "month" ? -28 : -7),
                  )
                }
              >
                <CaretLeft size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Next period"
                onClick={() =>
                  setCalendarAnchor((day) =>
                    shiftIsoDay(day, calendarMode === "month" ? 28 : 7),
                  )
                }
              >
                <CaretRight size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() => setCalendarAnchor(today)}
              >
                Today
              </button>
            </div>
          )}
        </div>

        <div className="toolbar-actions">
          {view === "calendar" && (
            <div className="segmented" role="group" aria-label="Calendar grid">
              <button
                type="button"
                aria-pressed={calendarMode === "month"}
                onClick={() => setCalendarMode("month")}
              >
                Month
              </button>
              <button
                type="button"
                aria-pressed={calendarMode === "week"}
                onClick={() => setCalendarMode("week")}
              >
                Week
              </button>
            </div>
          )}
          <button
            type="button"
            className="quiet"
            aria-disabled={busy}
            onClick={() => busy || setRevision((r) => r + 1)}
          >
            Refresh
          </button>
          {canWrite && (view === "calendar" || view === "drafts") && (
            <button
              type="button"
              className="primary"
              onClick={() => openDraftEditor(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New draft
            </button>
          )}
          {canWrite && view === "campaigns" && (
            <button
              type="button"
              className="primary"
              onClick={() => openCampaignEditor(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New campaign
            </button>
          )}
          {canWrite && view === "utm" && (
            <button
              type="button"
              className="primary"
              onClick={() => openUtmEditor(null)}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New UTM link
            </button>
          )}
          {canWrite && view === "learnings" && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setProposingLearning((n) => n + 1);
                learningDialogRef.current?.showModal();
              }}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              Propose learning
            </button>
          )}
        </div>
      </header>

      <p className="view-description">{meta.description}</p>

      {(view === "calendar" || view === "drafts") && (
        <div className="view-toolbar studio-filters">
          <label>
            <span className="sr-only">Filter by channel</span>
            <select
              aria-label="Filter by channel"
              value={channelFilter}
              onChange={(e) =>
                setChannelFilter(e.target.value as StudioChannel | "all")
              }
            >
              <option value="all">All channels</option>
              {StudioChannel.options.map((ch) => (
                <option key={ch} value={ch}>
                  {CHANNEL_LABELS[ch]}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Filter by status</span>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as StudioDraftStatus | "all")
              }
            >
              <option value="all">All statuses</option>
              {StudioDraftStatus.options.map((st) => (
                <option key={st} value={st}>
                  {STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {error && (
        <p className="notice danger" role="alert">
          <Warning size={16} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      {statusNotice && (
        <p className="notice" role="status">
          <span>{statusNotice}</span>
        </p>
      )}

      <div className="view-body" aria-busy={busy}>
        {view === "calendar" && (
          <div className="studio-calendar-layout">
            <div className="studio-calendar-grid-wrap">
              <div className="studio-calendar-weekdays" aria-hidden="true">
                {WEEKDAY_HEADINGS.map((w) => (
                  <span key={w}>{w}</span>
                ))}
              </div>
              <div
                className={
                  calendarMode === "month"
                    ? "studio-calendar-month"
                    : "studio-calendar-week"
                }
                role="grid"
                aria-label={`Editorial ${calendarMode} calendar`}
              >
                {calendarDays.map((day) => {
                  const anchorMonth = calendarAnchor.slice(0, 7);
                  const dayItems = calendarScheduled.filter(
                    (d) =>
                      d.scheduledFor &&
                      dayInTimeZone(d.scheduledFor, d.timeZone) === day,
                  );
                  return (
                    <div
                      key={day}
                      role="gridcell"
                      className={`studio-calendar-cell${
                        calendarMode === "month" && !day.startsWith(anchorMonth)
                          ? " outside"
                          : ""
                      }${day === today ? " today" : ""}`}
                    >
                      <div className="studio-calendar-cell-head">
                        <span className="studio-calendar-daynum">
                          <time dateTime={day}>{Number(day.slice(8))}</time>
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Schedule draft on ${formatDay(day)}`}
                            title="New draft on this date"
                            onClick={() => openDraftEditor(null, day)}
                          >
                            <Plus size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {dayItems.map((draft) => (
                        <button
                          key={draft.id}
                          type="button"
                          className={`studio-calendar-chip studio-channel-${draft.channel}`}
                          onClick={() => openDraftEditor(draft)}
                        >
                          <span className="studio-calendar-chip-title">
                            {draft.title}
                          </span>
                          <span className="studio-calendar-chip-meta">
                            <span>{CHANNEL_LABELS[draft.channel]}</span>
                            <span>{STATUS_LABELS[draft.status]}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>

            <aside className="studio-backlog" aria-label="Unscheduled backlog">
              <h2>Unscheduled backlog ({calendarUnscheduled.length})</h2>
              {calendarUnscheduled.length === 0 ? (
                <p className="studio-muted">
                  All active drafts have scheduled dates.
                </p>
              ) : (
                <div className="studio-backlog-list">
                  {calendarUnscheduled.map((draft) => (
                    <div key={draft.id} className="studio-backlog-item">
                      <div className="studio-backlog-item-head">
                        <ChannelBadge channel={draft.channel} />
                        <span className="badge">
                          {STATUS_LABELS[draft.status]}
                        </span>
                      </div>
                      <strong>{draft.title}</strong>
                      <div className="studio-draft-card-actions">
                        <button
                          type="button"
                          className="quiet"
                          onClick={() => openDraftEditor(draft, today)}
                        >
                          <NotePencil size={13} aria-hidden="true" />
                          Schedule / Edit
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </aside>
          </div>
        )}

        {view === "drafts" && (
          <>
            {drafts.length === 0 && !busy ? (
              <div className="empty-state">
                <NotePencil size={20} aria-hidden="true" />
                <h2>No content drafts yet</h2>
                <p>
                  Create a draft grounded in Memory entries and attach a tracked
                  UTM link.
                </p>
              </div>
            ) : (
              <div className="studio-board">
                {(statusFilter === "archived"
                  ? (["archived"] as const)
                  : BOARD_STATUSES
                ).map((colStatus) => {
                  const colDrafts = drafts.filter(
                    (d) => d.status === colStatus,
                  );
                  return (
                    <div key={colStatus} className="studio-board-col">
                      <div className="studio-board-col-head">
                        <span>{STATUS_LABELS[colStatus]}</span>
                        <span className="badge">{colDrafts.length}</span>
                      </div>
                      {colDrafts.map((draft) => (
                        <article key={draft.id} className="studio-draft-card">
                          <div className="studio-backlog-item-head">
                            <ChannelBadge channel={draft.channel} />
                            <span className="studio-muted">
                              {FORMAT_LABELS[draft.format]}
                            </span>
                          </div>
                          <strong>{draft.title}</strong>
                          {draft.scheduledFor && (
                            <span className="studio-muted">
                              {formatDateTime(draft.scheduledFor)} (
                              {draft.timeZone})
                            </span>
                          )}
                          {draft.memoryRefs.length > 0 && (
                            <span className="studio-muted">
                              <BookOpen size={12} aria-hidden="true" />{" "}
                              {draft.memoryRefs.length} memory ref
                              {draft.memoryRefs.length === 1 ? "" : "s"}
                            </span>
                          )}
                          <div className="studio-draft-card-actions">
                            <button
                              type="button"
                              className="quiet"
                              onClick={() => openDraftEditor(draft)}
                            >
                              Open / Export
                            </button>
                            {canWrite && draft.status === "idea" && (
                              <button
                                type="button"
                                className="quiet"
                                onClick={() =>
                                  void transitionDraftStatus(draft, "draft")
                                }
                              >
                                Move to draft
                              </button>
                            )}
                            {canWrite &&
                              (draft.status === "draft" ||
                                draft.status === "scheduled") && (
                                <button
                                  type="button"
                                  className="quiet"
                                  onClick={() =>
                                    void transitionDraftStatus(
                                      draft,
                                      "ready_for_export",
                                    )
                                  }
                                >
                                  Ready to export
                                </button>
                              )}
                          </div>
                        </article>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {view === "publications" && (
          <PublicationsView
            actions={actions}
            canWrite={canWrite}
            canPublish={canPublish}
            refreshKey={revision + (records?.revision ?? 0)}
            onOpenRecord={(id) =>
              records?.open({ module: "studio", type: "publication", id })
            }
            onStatusNotice={setStatusNotice}
          />
        )}

        {view === "connections" && (
          <ConnectionsView
            actions={actions}
            canManage={canManage}
            refreshKey={revision + (records?.revision ?? 0)}
            onStatusNotice={setStatusNotice}
          />
        )}

        {view === "campaigns" && (
          <>
            {campaigns.length === 0 && !busy ? (
              <div className="empty-state">
                <Megaphone size={20} aria-hidden="true" />
                <h2>No campaigns yet</h2>
                <p>
                  Group related drafts and UTM tracking links into a campaign.
                </p>
              </div>
            ) : (
              <div className="studio-card-grid">
                {campaigns.map((camp) => (
                  <article key={camp.id} className="studio-card">
                    <div className="studio-card-head">
                      <h3>{camp.name}</h3>
                      <span className="badge">{camp.status}</span>
                    </div>
                    {camp.goal && <p>{camp.goal}</p>}
                    {camp.description && (
                      <p className="studio-muted">{camp.description}</p>
                    )}
                    {camp.defaultUtmCampaign && (
                      <p className="studio-muted">
                        Default <code>utm_campaign</code>:{" "}
                        <code>{camp.defaultUtmCampaign}</code>
                      </p>
                    )}
                    {(camp.startDate || camp.endDate) && (
                      <p className="studio-muted">
                        Dates:{" "}
                        {camp.startDate ? formatDay(camp.startDate) : "Open"} →{" "}
                        {camp.endDate ? formatDay(camp.endDate) : "Open"}
                      </p>
                    )}
                    {canWrite && (
                      <div className="toolbar-actions">
                        <button
                          type="button"
                          className="quiet"
                          onClick={() => openCampaignEditor(camp)}
                        >
                          Edit
                        </button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </>
        )}

        {view === "utm" && (
          <>
            {utmLinks.length === 0 && !busy ? (
              <div className="empty-state">
                <LinkSimple size={20} aria-hidden="true" />
                <h2>No UTM links yet</h2>
                <p>
                  Build normalized tracking links pointing to active Capture
                  forms or HTTPS landing URLs.
                </p>
              </div>
            ) : (
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Label</th>
                    <th>Destination</th>
                    <th>UTM parameters</th>
                    <th>Tracked URL</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {utmLinks.map((link) => (
                    <tr key={link.id}>
                      <td>
                        {canWrite ? (
                          <button
                            type="button"
                            className="record-link"
                            onClick={() => openUtmEditor(link)}
                          >
                            {link.label}
                          </button>
                        ) : (
                          link.label
                        )}
                      </td>
                      <td>
                        <span className="badge">{link.destinationType}</span>{" "}
                        {link.captureFormSlug ? (
                          <code>/p/f/{link.captureFormSlug}</code>
                        ) : null}
                      </td>
                      <td>
                        <code>
                          {link.utmSource} / {link.utmMedium} /{" "}
                          {link.utmCampaign}
                        </code>
                      </td>
                      <td className="studio-url-preview">
                        <code>{link.builtUrl}</code>
                      </td>
                      <td>
                        <div className="toolbar-actions">
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => {
                              void navigator.clipboard
                                ?.writeText(link.builtUrl)
                                .then(() =>
                                  setStatusNotice(
                                    `Copied URL for "${link.label}".`,
                                  ),
                                );
                            }}
                          >
                            <Copy size={14} aria-hidden="true" />
                            Copy
                          </button>
                          {canWrite && (
                            <button
                              type="button"
                              className="quiet"
                              aria-label={`Delete ${link.label}`}
                              onClick={() => void deleteUtmLink(link)}
                            >
                              <Trash size={14} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {view === "learnings" && (
          <>
            {learnings.length === 0 && !busy ? (
              <div className="empty-state">
                <Lightbulb size={20} aria-hidden="true" />
                <h2>No learning proposals yet</h2>
                <p>
                  Agents and team members can propose learnings here for human
                  review before promoting into Business Memory.
                </p>
              </div>
            ) : (
              <div className="studio-card-grid">
                {learnings.map((item) => (
                  <article key={item.id} className="studio-card">
                    <div className="studio-card-head">
                      <h3>{item.title}</h3>
                      <span
                        className={`badge${
                          item.status === "promoted"
                            ? " success"
                            : item.status === "rejected"
                              ? " danger"
                              : ""
                        }`}
                      >
                        {PROMOTION_STATUS_LABELS[item.status]}
                      </span>
                    </div>
                    <p>{item.body}</p>
                    <p className="studio-muted">
                      Kind: {item.kind} • Scope:{" "}
                      {item.scopeLabel ?? item.scopeKind} • Proposed by{" "}
                      {item.proposedByKind}
                    </p>
                    {item.tags.length > 0 && (
                      <div className="studio-memory-chip-list">
                        {item.tags.map((t) => (
                          <span key={t} className="badge">
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                    {item.status === "proposed" && canPromote && (
                      <div className="toolbar-actions">
                        <button
                          type="button"
                          className="primary"
                          onClick={() => void promoteLearning(item)}
                        >
                          <Check size={14} aria-hidden="true" />
                          Promote to Memory
                        </button>
                        <button
                          type="button"
                          className="quiet"
                          onClick={() => void rejectLearning(item)}
                        >
                          <X size={14} aria-hidden="true" />
                          Reject
                        </button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <Dialog
        ref={draftDialogRef}
        aria-label={editingDraft.draft ? "Edit draft" : "New draft"}
        className="studio-dialog"
        onCancel={(e) => {
          if (dialogBusy) e.preventDefault();
        }}
      >
        <DraftEditorDialog
          key={editingDraft.opened}
          actions={actions}
          draft={editingDraft.draft}
          defaultDay={editingDraft.defaultDay}
          defaultTimeZone={studioConfig?.defaultTimeZone ?? null}
          storageConfigured={studioConfig?.storageConfigured ?? false}
          campaigns={campaigns}
          utmLinks={utmLinks}
          memoryEntries={memoryEntries}
          canWrite={canWrite}
          canPublish={canPublish}
          busy={dialogBusy}
          setBusy={setDialogBusy}
          onStatusNotice={setStatusNotice}
          onOpenPublications={() => {
            draftDialogRef.current?.close();
            selectView("publications");
          }}
          onDone={(saved) => {
            draftDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>

      <Dialog
        ref={campaignDialogRef}
        aria-label={editingCampaign.campaign ? "Edit campaign" : "New campaign"}
        className="studio-dialog"
        onCancel={(e) => {
          if (dialogBusy) e.preventDefault();
        }}
      >
        <CampaignEditorDialog
          key={editingCampaign.opened}
          actions={actions}
          campaign={editingCampaign.campaign}
          busy={dialogBusy}
          setBusy={setDialogBusy}
          onDone={(saved) => {
            campaignDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>

      <Dialog
        ref={utmDialogRef}
        aria-label={editingUtm.link ? "Edit UTM link" : "New UTM link"}
        className="studio-dialog"
        onCancel={(e) => {
          if (dialogBusy) e.preventDefault();
        }}
      >
        <UtmEditorDialog
          key={editingUtm.opened}
          actions={actions}
          link={editingUtm.link}
          defaultUtmSource={studioConfig?.defaultUtmSource ?? null}
          campaigns={campaigns}
          captureForms={captureForms}
          busy={dialogBusy}
          setBusy={setDialogBusy}
          onDone={(saved) => {
            utmDialogRef.current?.close();
            if (saved) setRevision((r) => r + 1);
          }}
        />
      </Dialog>

      <Dialog
        ref={learningDialogRef}
        aria-label="Propose learning"
        className="studio-dialog"
        onCancel={(e) => {
          if (dialogBusy) e.preventDefault();
        }}
      >
        <ProposeLearningDialog
          key={proposingLearning}
          actions={actions}
          campaigns={campaigns}
          drafts={drafts}
          busy={dialogBusy}
          setBusy={setDialogBusy}
          onDone={(saved) => {
            learningDialogRef.current?.close();
            if (saved) {
              setStatusNotice("Proposed learning for human review.");
              setRevision((r) => r + 1);
            }
          }}
        />
      </Dialog>
    </section>
  );
}

function DraftEditorDialog({
  actions,
  draft,
  defaultDay,
  defaultTimeZone,
  storageConfigured,
  campaigns,
  utmLinks,
  memoryEntries,
  canWrite,
  canPublish,
  busy,
  setBusy,
  onStatusNotice,
  onOpenPublications,
  onDone,
}: {
  actions: ActionClient;
  draft: StudioDraftRecord | null;
  defaultDay?: string | undefined;
  defaultTimeZone?: string | null | undefined;
  storageConfigured?: boolean | undefined;
  campaigns: readonly StudioCampaignRecord[];
  utmLinks: readonly StudioUtmLinkRecord[];
  memoryEntries: readonly MemoryEntry[];
  canWrite: boolean;
  canPublish: boolean;
  busy: boolean;
  setBusy(value: boolean): void;
  onStatusNotice(message: string): void;
  onOpenPublications?(): void;
  onDone(saved: boolean): void;
}) {
  const [title, setTitle] = useState(draft?.title ?? "");
  const [channel, setChannel] = useState<StudioChannel>(
    draft?.channel ?? "linkedin",
  );
  const [format, setFormat] = useState<StudioFormat>(draft?.format ?? "post");
  const [status, setStatus] = useState<StudioDraftStatus>(
    draft?.status ?? (defaultDay ? "scheduled" : "idea"),
  );
  const [campaignId, setCampaignId] = useState(draft?.campaignId ?? "");
  const [utmLinkId, setUtmLinkId] = useState(draft?.utmLinkId ?? "");
  const [scheduledLocal, setScheduledLocal] = useState(() =>
    draft?.scheduledFor
      ? toLocalDateTimeInput(draft.scheduledFor)
      : defaultDay
        ? `${defaultDay}T09:00`
        : "",
  );
  const [timeZone, setTimeZone] = useState(
    () => draft?.timeZone ?? defaultTimeZone ?? browserTimeZone(),
  );
  const [batchTag, setBatchTag] = useState(draft?.batchTag ?? "");
  const [hook, setHook] = useState(draft?.bodyJson.hook ?? "");
  const [bodyText, setBodyText] = useState(draft?.bodyText ?? "");
  const deriveBodySections = (text: string) =>
    text
      .split(/\r?\n\s*\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

  // Enter explicit structured-sections mode ONLY when stored sections diverge from bodyText paragraphs.
  const [hasStructuredSections, setHasStructuredSections] = useState(() => {
    const stored = draft?.bodyJson.sections ?? [];
    if (stored.length === 0) return false;
    const derived = deriveBodySections(draft?.bodyText ?? "");
    if (stored.length !== derived.length) return true;
    return stored.some((val, idx) => val !== derived[idx]);
  });
  const [sectionsList, setSectionsList] = useState<string[]>(() =>
    draft?.bodyJson.sections && draft.bodyJson.sections.length > 0
      ? [...draft.bodyJson.sections]
      : [],
  );
  const [cta, setCta] = useState(draft?.bodyJson.cta ?? "");
  const [hashtagsRaw, setHashtagsRaw] = useState(
    draft?.bodyJson.hashtags.join(", ") ?? "",
  );
  const [notes, setNotes] = useState(draft?.bodyJson.notes ?? "");
  const [memoryRefs, setMemoryRefs] = useState<StudioMemoryRefInput[]>(() =>
    (draft?.memoryRefs ?? []).map((r) => ({ kind: r.kind, id: r.id })),
  );
  const [newMemoryId, setNewMemoryId] = useState("");
  const [exportFormat, setExportFormat] = useState<StudioExportFormat>("channel_text");
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  const selectedUtm = utmLinks.find((u) => u.id === utmLinkId) ?? null;

  const resolvedSections = useMemo(() => {
    if (hasStructuredSections) {
      return sectionsList.map((s) => s.trim()).filter(Boolean);
    }
    return deriveBodySections(bodyText);
  }, [hasStructuredSections, sectionsList, bodyText]);

  const isDirty = useMemo(() => {
    if (!draft) return true;
    const initialScheduled = draft.scheduledFor
      ? toLocalDateTimeInput(draft.scheduledFor)
      : "";
    const initialHashtags = draft.bodyJson.hashtags.join(", ");
    const initialMem = (draft.memoryRefs ?? [])
      .map((r) => `${r.kind}:${r.id}`)
      .join("|");
    const currentMem = memoryRefs.map((r) => `${r.kind}:${r.id}`).join("|");
    const initialSections = (draft.bodyJson.sections ?? []).join("\u0000");
    const currentSections = resolvedSections.join("\u0000");
    return (
      title !== draft.title ||
      channel !== draft.channel ||
      format !== draft.format ||
      status !== draft.status ||
      campaignId !== (draft.campaignId ?? "") ||
      utmLinkId !== (draft.utmLinkId ?? "") ||
      scheduledLocal !== initialScheduled ||
      timeZone !== draft.timeZone ||
      batchTag !== (draft.batchTag ?? "") ||
      hook !== (draft.bodyJson.hook ?? "") ||
      bodyText !== draft.bodyText ||
      currentSections !== initialSections ||
      cta !== (draft.bodyJson.cta ?? "") ||
      hashtagsRaw !== initialHashtags ||
      notes !== (draft.bodyJson.notes ?? "") ||
      currentMem !== initialMem
    );
  }, [
    draft,
    title,
    channel,
    format,
    status,
    campaignId,
    utmLinkId,
    scheduledLocal,
    timeZone,
    batchTag,
    hook,
    bodyText,
    resolvedSections,
    cta,
    hashtagsRaw,
    notes,
    memoryRefs,
  ]);

  const previewDraft: StudioDraftRecord = useMemo(() => {
    const hashtags = hashtagsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const nowIso = new Date().toISOString();
    return {
      id: draft?.id ?? "00000000-0000-4000-8000-000000000000",
      campaignId: campaignId || null,
      channel,
      format,
      title: title.trim() || "Untitled draft",
      bodyText,
      bodyJson: {
        ...(hook.trim() ? { hook: hook.trim() } : {}),
        sections: resolvedSections,
        ...(cta.trim() ? { cta: cta.trim() } : {}),
        hashtags,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      },
      memoryRefs: draft?.memoryRefs ?? [],
      utmLinkId: utmLinkId || null,
      utmUrl: selectedUtm?.builtUrl ?? draft?.utmUrl ?? null,
      scheduledFor: fromLocalDateTimeInput(scheduledLocal),
      timeZone: timeZone.trim() || defaultTimeZone || "UTC",
      status,
      externalKey: draft?.externalKey ?? null,
      batchTag: batchTag.trim() || null,
      exportedAt: draft?.exportedAt ?? null,
      version: draft?.version ?? 1,
      createdBy: draft?.createdBy ?? "preview",
      updatedBy: draft?.updatedBy ?? "preview",
      createdAt: draft?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
  }, [
    draft,
    campaignId,
    channel,
    format,
    title,
    bodyText,
    resolvedSections,
    hook,
    cta,
    hashtagsRaw,
    notes,
    utmLinkId,
    selectedUtm,
    scheduledLocal,
    timeZone,
    defaultTimeZone,
    status,
    batchTag,
  ]);

  const exportPreview = useMemo(
    () => exportDraft(previewDraft, exportFormat),
    [previewDraft, exportFormat],
  );

  function addMemoryRef(kind: "entry" | "brief", rawId: string) {
    const parsed = z.uuid().safeParse(rawId.trim());
    if (!parsed.success) {
      setError("Enter a valid UUID for the Memory entry or brief.");
      return;
    }
    setError("");
    setMemoryRefs((prev) =>
      prev.some((r) => r.kind === kind && r.id === parsed.data)
        ? prev
        : [...prev, { kind, id: parsed.data }].slice(0, 10),
    );
    setNewMemoryId("");
  }

  return (
    <form
      className="studio-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !canWrite) return;
        setBusy(true);
        setError("");
        try {
          const scheduledFor = fromLocalDateTimeInput(scheduledLocal);
          const hashtags = hashtagsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const payload = {
            campaignId: campaignId || null,
            channel,
            format,
            title: title.trim(),
            bodyText,
            bodyJson: {
              ...(hook.trim() ? { hook: hook.trim() } : {}),
              sections: resolvedSections,
              ...(cta.trim() ? { cta: cta.trim() } : {}),
              hashtags,
              ...(notes.trim() ? { notes: notes.trim() } : {}),
            },
            memoryRefs,
            utmLinkId: utmLinkId || null,
            scheduledFor,
            timeZone: timeZone.trim() || defaultTimeZone || "UTC",
            status,
            batchTag: batchTag.trim() || null,
          };

          if (draft) {
            await actions.execute(
              "studio.draft.update",
              {
                id: draft.id,
                expectedVersion: draft.version,
                ...payload,
              },
              retryKey,
            );
          } else {
            await actions.execute("studio.draft.create", payload, retryKey);
          }
          onDone(true);
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{draft ? `Edit: ${draft.title}` : "New content draft"}</h2>
      <div className="studio-editor-split">
        <div className="studio-form-grid">
          <div>
            <label htmlFor="sd-title">Title</label>
            <input
              id="sd-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={!canWrite}
              required
            />
          </div>
          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-channel">Channel</label>
              <select
                id="sd-channel"
                value={channel}
                onChange={(e) => setChannel(e.target.value as StudioChannel)}
                disabled={!canWrite}
              >
                {StudioChannel.options.map((ch) => (
                  <option key={ch} value={ch}>
                    {CHANNEL_LABELS[ch]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sd-format">Format</label>
              <select
                id="sd-format"
                value={format}
                onChange={(e) => setFormat(e.target.value as StudioFormat)}
                disabled={!canWrite}
              >
                {StudioFormat.options.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {FORMAT_LABELS[fmt]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sd-status">Status</label>
              <select
                id="sd-status"
                value={status}
                onChange={(e) => setStatus(e.target.value as StudioDraftStatus)}
                disabled={!canWrite}
              >
                {StudioDraftStatus.options.map((st) => (
                  <option key={st} value={st}>
                    {STATUS_LABELS[st]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-campaign">Campaign</label>
              <select
                id="sd-campaign"
                value={campaignId}
                onChange={(e) => setCampaignId(e.target.value)}
                disabled={!canWrite}
              >
                <option value="">None</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sd-utm">UTM Link</label>
              <select
                id="sd-utm"
                value={utmLinkId}
                onChange={(e) => setUtmLinkId(e.target.value)}
                disabled={!canWrite}
              >
                <option value="">None</option>
                {utmLinks.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label} ({u.utmSource}/{u.utmCampaign})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-scheduled">Scheduled for</label>
              <input
                id="sd-scheduled"
                type="datetime-local"
                value={scheduledLocal}
                onChange={(e) => setScheduledLocal(e.target.value)}
                disabled={!canWrite}
              />
            </div>
            <div>
              <label htmlFor="sd-tz">Time zone (IANA)</label>
              <input
                id="sd-tz"
                value={timeZone}
                onChange={(e) => setTimeZone(e.target.value)}
                disabled={!canWrite}
                placeholder="UTC"
              />
            </div>
          </div>

          <div>
            <label htmlFor="sd-hook">Hook</label>
            <input
              id="sd-hook"
              value={hook}
              onChange={(e) => setHook(e.target.value)}
              disabled={!canWrite}
              placeholder="Opening line or hook"
            />
          </div>
          <div>
            <label htmlFor="sd-body">Body (paragraphs separated by blank lines)</label>
            <textarea
              id="sd-body"
              rows={5}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
              disabled={!canWrite}
            />
          </div>
          <div>
            <label className="studio-muted">
              <input
                type="checkbox"
                checked={hasStructuredSections}
                disabled={!canWrite}
                onChange={(e) => {
                  const next = e.target.checked;
                  setHasStructuredSections(next);
                  if (next && sectionsList.length === 0) {
                    const derived = deriveBodySections(bodyText);
                    setSectionsList(derived.length > 0 ? derived : [""]);
                  }
                }}
              />{" "}
              Use explicit structured sections (overrides blank-line body splitting)
            </label>
            {hasStructuredSections && (
              <div className="studio-form-grid">
                {sectionsList.map((sec, idx) => (
                  <div key={idx} className="studio-section-row">
                    <textarea
                      aria-label={`Structured section ${idx + 1}`}
                      rows={2}
                      value={sec}
                      onChange={(e) =>
                        setSectionsList((prev) =>
                          prev.map((v, i) => (i === idx ? e.target.value : v)),
                        )
                      }
                      disabled={!canWrite}
                    />
                    {canWrite && (
                      <button
                        type="button"
                        className="quiet"
                        aria-label={`Remove section ${idx + 1}`}
                        onClick={() =>
                          setSectionsList((prev) =>
                            prev.filter((_, i) => i !== idx),
                          )
                        }
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ))}
                {canWrite && (
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => setSectionsList((prev) => [...prev, ""])}
                  >
                    + Add section
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-batch-tag">Batch tag (optional)</label>
              <input
                id="sd-batch-tag"
                value={batchTag}
                onChange={(e) => setBatchTag(e.target.value)}
                disabled={!canWrite}
                placeholder="weekly-drop-2026-w52"
              />
            </div>
            <div>
              <label htmlFor="sd-notes">Internal notes</label>
              <input
                id="sd-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={!canWrite}
              />
            </div>
          </div>
          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-cta">Call to action</label>
              <input
                id="sd-cta"
                value={cta}
                onChange={(e) => setCta(e.target.value)}
                disabled={!canWrite}
              />
            </div>
            <div>
              <label htmlFor="sd-tags">Hashtags (comma-separated)</label>
              <input
                id="sd-tags"
                value={hashtagsRaw}
                onChange={(e) => setHashtagsRaw(e.target.value)}
                disabled={!canWrite}
                placeholder="growth, b2b"
              />
            </div>
          </div>

          <div>
            <label>Memory grounding ({memoryRefs.length}/10)</label>
            {canWrite && (
              <div className="studio-form-row">
                {memoryEntries.length > 0 && (
                  <select
                    aria-label="Pick memory entry"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) addMemoryRef("entry", e.target.value);
                    }}
                  >
                    <option value="">Attach Memory entry…</option>
                    {memoryEntries.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        [{entry.kind}] {entry.title}
                      </option>
                    ))}
                  </select>
                )}
                <div className="toolbar-actions">
                  <input
                    aria-label="Memory UUID"
                    value={newMemoryId}
                    onChange={(e) => setNewMemoryId(e.target.value)}
                    placeholder="Memory entry or brief UUID"
                  />
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => addMemoryRef("entry", newMemoryId)}
                  >
                    + Entry
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => addMemoryRef("brief", newMemoryId)}
                  >
                    + Brief
                  </button>
                </div>
              </div>
            )}
            {memoryRefs.length > 0 && (
              <div className="studio-memory-chip-list">
                {memoryRefs.map((ref) => {
                  const snap = draft?.memoryRefs.find(
                    (s) => s.kind === ref.kind && s.id === ref.id,
                  );
                  return (
                    <span
                      key={`${ref.kind}:${ref.id}`}
                      className="studio-memory-chip"
                    >
                      <span>
                        {ref.kind}: {snap ? snap.title : ref.id.slice(0, 8)}
                      </span>
                      {canWrite && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Remove ${ref.kind} reference`}
                          onClick={() =>
                            setMemoryRefs((prev) =>
                              prev.filter(
                                (item) =>
                                  !(
                                    item.kind === ref.kind &&
                                    item.id === ref.id
                                  ),
                              ),
                            )
                          }
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
            {draft && (
              <DraftMediaAndPublishPanel
                actions={actions}
                draft={draft}
                isDirty={isDirty}
                storageConfigured={Boolean(storageConfigured)}
                canWrite={canWrite}
                canPublish={canPublish}
                onStatusNotice={onStatusNotice}
                onOpenPublications={onOpenPublications}
              />
            )}
          </div>
        </div>

        <aside className="studio-preview-panel" aria-label="Manual copy and export preview">
          <div className="studio-card-head">
            <strong>Channel preview &amp; manual export</strong>
            <span className="studio-muted">
              {exportPreview.characterCount} chars
            </span>
          </div>
          <div className="segmented" role="group" aria-label="Export format">
            {(["channel_text", "markdown", "json"] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                aria-pressed={exportFormat === fmt}
                onClick={() => setExportFormat(fmt)}
              >
                {fmt}
              </button>
            ))}
          </div>
          {exportPreview.threadParts ? (
            <div className="studio-thread-list">
              {exportPreview.threadParts.map((part, idx) => (
                <div key={idx} className="studio-thread-part">
                  <div>{part}</div>
                  <span className="studio-thread-count">
                    {part.length}/280 chars
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <pre className="studio-preview-pre">{exportPreview.content}</pre>
          )}
          <div className="toolbar-actions">
            <button
              type="button"
              className="quiet"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(exportPreview.content)
                  .then(() =>
                    onStatusNotice(
                      `Copied ${exportFormat} export for "${previewDraft.title}".`,
                    ),
                  );
              }}
            >
              <Copy size={14} aria-hidden="true" />
              Copy
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() =>
                downloadTextFile(
                  exportPreview.filename,
                  exportPreview.mimeType,
                  exportPreview.content,
                )
              }
            >
              <DownloadSimple size={14} aria-hidden="true" />
              Download {exportPreview.filename}
            </button>
            {draft && canWrite && draft.status !== "archived" && (
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    await actions.execute(
                      "studio.draft.markExported",
                      { id: draft.id, expectedVersion: draft.version },
                      crypto.randomUUID(),
                    );
                    onStatusNotice(`Marked "${draft.title}" as exported.`);
                    onDone(true);
                  } catch (err) {
                    setError(errorText(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <PaperPlaneTilt size={14} aria-hidden="true" />
                Mark exported
              </button>
            )}
          </div>
        </aside>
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
          onClick={() => onDone(false)}
        >
          Close
        </button>
        {canWrite && (
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save draft"}
          </button>
        )}
      </div>
    </form>
  );
}

function CampaignEditorDialog({
  actions,
  campaign,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  campaign: StudioCampaignRecord | null;
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  return (
    <form
      className="studio-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fd = new FormData(e.currentTarget);
        const name = String(fd.get("name") ?? "").trim();
        const description = String(fd.get("description") ?? "").trim() || null;
        const goal = String(fd.get("goal") ?? "").trim() || null;
        const defaultUtmCampaign =
          String(fd.get("defaultUtmCampaign") ?? "").trim() || null;
        const status = String(
          fd.get("status") ?? "planning",
        ) as StudioCampaignStatus;
        const startDate = fromLocalDateTimeInput(
          String(fd.get("startDate") ?? ""),
        );
        const endDate = fromLocalDateTimeInput(String(fd.get("endDate") ?? ""));

        setBusy(true);
        setError("");
        try {
          if (campaign) {
            await actions.execute(
              "studio.campaign.update",
              {
                id: campaign.id,
                expectedVersion: campaign.version,
                name,
                description,
                goal,
                defaultUtmCampaign,
                status,
                startDate,
                endDate,
              },
              retryKey,
            );
          } else {
            await actions.execute(
              "studio.campaign.create",
              {
                name,
                description,
                goal,
                defaultUtmCampaign,
                status,
                startDate,
                endDate,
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
      <h2>{campaign ? `Edit ${campaign.name}` : "New campaign"}</h2>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sc-name">Name</label>
          <input
            id="sc-name"
            name="name"
            defaultValue={campaign?.name ?? ""}
            required
          />
        </div>
        <div>
          <label htmlFor="sc-status">Status</label>
          <select
            id="sc-status"
            name="status"
            defaultValue={campaign?.status ?? "planning"}
          >
            {StudioCampaignStatus.options.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor="sc-goal">Goal</label>
        <input
          id="sc-goal"
          name="goal"
          defaultValue={campaign?.goal ?? ""}
          placeholder="Drive qualified demos for Q4 release"
        />
      </div>
      <div>
        <label htmlFor="sc-desc">Description</label>
        <textarea
          id="sc-desc"
          name="description"
          rows={3}
          defaultValue={campaign?.description ?? ""}
        />
      </div>
      <div>
        <label htmlFor="sc-utm">Default UTM campaign</label>
        <input
          id="sc-utm"
          name="defaultUtmCampaign"
          defaultValue={campaign?.defaultUtmCampaign ?? ""}
          placeholder="q4-launch"
        />
      </div>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sc-start">Start date (optional)</label>
          <input
            id="sc-start"
            name="startDate"
            type="datetime-local"
            defaultValue={toLocalDateTimeInput(campaign?.startDate ?? null)}
          />
        </div>
        <div>
          <label htmlFor="sc-end">End date (optional)</label>
          <input
            id="sc-end"
            name="endDate"
            type="datetime-local"
            defaultValue={toLocalDateTimeInput(campaign?.endDate ?? null)}
          />
        </div>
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
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save campaign"}
        </button>
      </div>
    </form>
  );
}

function UtmEditorDialog({
  actions,
  link,
  defaultUtmSource,
  campaigns,
  captureForms,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  link: StudioUtmLinkRecord | null;
  defaultUtmSource?: string | null | undefined;
  campaigns: readonly StudioCampaignRecord[];
  captureForms: readonly CaptureFormRecord[];
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [label, setLabel] = useState(link?.label ?? "");
  const [campaignId, setCampaignId] = useState(link?.campaignId ?? "");
  const [destinationType, setDestinationType] =
    useState<StudioUtmDestinationType>(
      link?.destinationType ?? "capture_form",
    );
  const [captureFormSlug, setCaptureFormSlug] = useState(
    link?.captureFormSlug ?? captureForms[0]?.slug ?? "",
  );
  const [landingUrl, setLandingUrl] = useState(
    link?.destinationType === "landing_url" ? link.baseUrl : "",
  );
  const [utmSource, setUtmSource] = useState(
    link?.utmSource ?? defaultUtmSource ?? "newsletter",
  );
  const [utmMedium, setUtmMedium] = useState(link?.utmMedium ?? "email");
  const [utmCampaign, setUtmCampaign] = useState(link?.utmCampaign ?? "");
  const [utmTerm, setUtmTerm] = useState(link?.utmTerm ?? "");
  const [utmContent, setUtmContent] = useState(link?.utmContent ?? "");
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  const livePreview = useMemo(() => {
    try {
      const base =
        destinationType === "capture_form"
          ? `https://app.example/p/f/${encodeURIComponent(captureFormSlug.trim() || "form-slug")}`
          : landingUrl.trim();
      if (!base) return "";
      return assembleUtmUrl({
        baseUrl: base,
        utmSource,
        utmMedium,
        utmCampaign,
        utmTerm,
        utmContent,
      }).builtUrl;
    } catch {
      return "";
    }
  }, [
    destinationType,
    captureFormSlug,
    landingUrl,
    utmSource,
    utmMedium,
    utmCampaign,
    utmTerm,
    utmContent,
  ]);

  return (
    <form
      className="studio-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          const basePayload = {
            campaignId: campaignId || null,
            label: label.trim(),
            destinationType,
            ...(destinationType === "capture_form"
              ? { captureFormSlug: captureFormSlug.trim(), landingUrl: null }
              : { landingUrl: landingUrl.trim(), captureFormSlug: null }),
            utmSource,
            utmMedium,
            utmCampaign,
            utmTerm: utmTerm.trim() || null,
            utmContent: utmContent.trim() || null,
          };

          if (link) {
            await actions.execute(
              "studio.utmLink.update",
              { id: link.id, expectedVersion: link.version, ...basePayload },
              retryKey,
            );
          } else {
            await actions.execute(
              "studio.utmLink.create",
              basePayload,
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
      <h2>{link ? `Edit ${link.label}` : "New UTM link"}</h2>
      <div className="studio-form-row">
        <div>
          <label htmlFor="su-label">Label</label>
          <input
            id="su-label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="su-camp">Campaign</label>
          <select
            id="su-camp"
            value={campaignId}
            onChange={(e) => setCampaignId(e.target.value)}
          >
            <option value="">None</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="studio-form-row">
        <div>
          <label htmlFor="su-dest">Destination type</label>
          <select
            id="su-dest"
            value={destinationType}
            onChange={(e) =>
              setDestinationType(e.target.value as StudioUtmDestinationType)
            }
          >
            <option value="capture_form">Capture form (/p/f/:slug)</option>
            <option value="landing_url">External HTTPS landing URL</option>
          </select>
        </div>
        {destinationType === "capture_form" ? (
          <div>
            <label htmlFor="su-slug">Capture form slug</label>
            {captureForms.length > 0 ? (
              <select
                id="su-slug"
                value={captureFormSlug}
                onChange={(e) => setCaptureFormSlug(e.target.value)}
                required
              >
                <option value="">Select active form…</option>
                {captureForms.map((f) => (
                  <option key={f.id} value={f.slug}>
                    {f.name} (/p/f/{f.slug})
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="su-slug"
                value={captureFormSlug}
                onChange={(e) => setCaptureFormSlug(e.target.value)}
                placeholder="early-access"
                required
              />
            )}
          </div>
        ) : (
          <div>
            <label htmlFor="su-url">HTTPS landing URL</label>
            <input
              id="su-url"
              type="url"
              value={landingUrl}
              onChange={(e) => setLandingUrl(e.target.value)}
              placeholder="https://example.com/pricing"
              required
            />
          </div>
        )}
      </div>

      <div className="studio-form-row">
        <div>
          <label htmlFor="su-src">utm_source</label>
          <input
            id="su-src"
            value={utmSource}
            onChange={(e) => setUtmSource(e.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="su-med">utm_medium</label>
          <input
            id="su-med"
            value={utmMedium}
            onChange={(e) => setUtmMedium(e.target.value)}
            required
          />
        </div>
        <div>
          <label htmlFor="su-utm-camp">utm_campaign</label>
          <input
            id="su-utm-camp"
            value={utmCampaign}
            onChange={(e) => setUtmCampaign(e.target.value)}
            required
          />
        </div>
      </div>

      <div className="studio-form-row">
        <div>
          <label htmlFor="su-term">utm_term (optional)</label>
          <input
            id="su-term"
            value={utmTerm}
            onChange={(e) => setUtmTerm(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="su-content">utm_content (optional)</label>
          <input
            id="su-content"
            value={utmContent}
            onChange={(e) => setUtmContent(e.target.value)}
          />
        </div>
      </div>

      {livePreview && (
        <div className="studio-url-preview" aria-live="polite">
          Preview: {livePreview}
        </div>
      )}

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
          {busy ? "Saving…" : "Save UTM link"}
        </button>
      </div>
    </form>
  );
}

function ProposeLearningDialog({
  actions,
  campaigns,
  drafts,
  busy,
  setBusy,
  onDone,
}: {
  actions: ActionClient;
  campaigns: readonly StudioCampaignRecord[];
  drafts: readonly StudioDraftRecord[];
  busy: boolean;
  setBusy(value: boolean): void;
  onDone(saved: boolean): void;
}) {
  const [scopeKind, setScopeKind] = useState<MemoryScopeKind>("workspace");
  const [error, setError] = useState("");
  const [retryKey, setRetryKey] = useState(() => crypto.randomUUID());

  return (
    <form
      className="studio-form-grid"
      onChange={() => setRetryKey(crypto.randomUUID())}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fd = new FormData(e.currentTarget);
        const title = String(fd.get("title") ?? "").trim();
        const body = String(fd.get("body") ?? "").trim();
        const kind = String(fd.get("kind") ?? "learning") as MemoryEntryKind;
        const campaignId = String(fd.get("campaignId") ?? "") || null;
        const draftId = String(fd.get("draftId") ?? "") || null;
        const scopeId =
          scopeKind === "workspace"
            ? null
            : String(fd.get("scopeId") ?? "").trim() || null;
        const scopeLabel = String(fd.get("scopeLabel") ?? "").trim() || null;
        const tags = String(fd.get("tags") ?? "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        const changeNote = String(fd.get("changeNote") ?? "").trim() || null;

        setBusy(true);
        setError("");
        try {
          await actions.execute(
            "studio.learning.propose",
            {
              title,
              body,
              kind,
              campaignId,
              draftId,
              scopeKind,
              scopeId,
              scopeLabel,
              tags,
              changeNote,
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
      <h2>Propose learning for Memory review</h2>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sl-title">Title</label>
          <input id="sl-title" name="title" required />
        </div>
        <div>
          <label htmlFor="sl-kind">Memory kind</label>
          <select id="sl-kind" name="kind" defaultValue="learning">
            {MemoryEntryKind.options.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor="sl-body">Learning body</label>
        <textarea id="sl-body" name="body" rows={4} required />
      </div>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sl-scope-kind">Scope</label>
          <select
            id="sl-scope-kind"
            value={scopeKind}
            onChange={(e) => setScopeKind(e.target.value as MemoryScopeKind)}
          >
            {MemoryScopeKind.options.map((sk) => (
              <option key={sk} value={sk}>
                {sk}
              </option>
            ))}
          </select>
        </div>
        {scopeKind !== "workspace" && (
          <div>
            <label htmlFor="sl-scope-id">Scope ID</label>
            <input id="sl-scope-id" name="scopeId" required />
          </div>
        )}
        <div>
          <label htmlFor="sl-scope-label">Scope label</label>
          <input id="sl-scope-label" name="scopeLabel" />
        </div>
      </div>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sl-campaign">Campaign (optional)</label>
          <select id="sl-campaign" name="campaignId" defaultValue="">
            <option value="">None</option>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="sl-draft">Source draft (optional)</label>
          <select id="sl-draft" name="draftId" defaultValue="">
            <option value="">None</option>
            {drafts.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="studio-form-row">
        <div>
          <label htmlFor="sl-tags">Tags (comma-separated)</label>
          <input id="sl-tags" name="tags" placeholder="messaging, q4" />
        </div>
        <div>
          <label htmlFor="sl-note">Change note</label>
          <input id="sl-note" name="changeNote" />
        </div>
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
          onClick={() => onDone(false)}
        >
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Submitting…" : "Propose learning"}
        </button>
      </div>
    </form>
  );
}

function DraftRecordView({
  reference,
  actions,
  onChanged,
  onUnavailable,
}: RecordPageProps) {
  const [draft, setDraft] = useState<StudioDraftRecord | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [format, setFormat] = useState<StudioExportFormat>("channel_text");
  const [busy, setBusy] = useState(false);

  const canRead = Boolean(actions?.permissions.includes("studio:read"));
  const canWrite = Boolean(actions?.permissions.includes("studio:write"));

  useEffect(() => {
    if (!actions || !canRead) return;
    let cancelled = false;
    setError("");
    void actions
      .execute("studio.draft.get", { id: reference.id })
      .then((res) => {
        if (!cancelled) {
          setDraft(StudioDraftRecord.parse(res));
          onUnavailable?.(false);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          if (isUnavailable(cause)) onUnavailable?.(true);
          setError(errorText(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, reference.id, onUnavailable]);

  if (!actions || !canRead) {
    return (
      <p className="module-status">Sign in with studio:read to view draft.</p>
    );
  }
  if (error) {
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  }
  if (!draft) {
    return (
      <p className="module-status" role="status">
        Loading draft…
      </p>
    );
  }

  const exported = exportDraft(draft, format);

  return (
    <div className="studio-record">
      <div className="studio-card-head">
        <h2>{draft.title}</h2>
        <div className="toolbar-actions">
          <ChannelBadge channel={draft.channel} />
          <span className="badge">{STATUS_LABELS[draft.status]}</span>
        </div>
      </div>

      <dl className="property-list">
        <dt>Format</dt>
        <dd>{FORMAT_LABELS[draft.format]}</dd>
        <dt>Time zone</dt>
        <dd>{draft.timeZone}</dd>
        {draft.scheduledFor && (
          <>
            <dt>Scheduled for</dt>
            <dd>{formatDateTime(draft.scheduledFor)}</dd>
          </>
        )}
        {draft.utmUrl && (
          <>
            <dt>Tracked UTM URL</dt>
            <dd>
              <code>{draft.utmUrl}</code>
            </dd>
          </>
        )}
      </dl>

      {draft.memoryRefs.length > 0 && (
        <div>
          <h3>Memory references</h3>
          <div className="studio-memory-chip-list">
            {draft.memoryRefs.map((ref) => (
              <span key={`${ref.kind}:${ref.id}`} className="studio-memory-chip">
                [{ref.kind}] {ref.title} (v{ref.version})
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="studio-preview-panel">
        <div className="segmented" role="group" aria-label="Export format">
          {(["channel_text", "markdown", "json"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              aria-pressed={format === fmt}
              onClick={() => setFormat(fmt)}
            >
              {fmt}
            </button>
          ))}
        </div>
        {exported.threadParts ? (
          <div className="studio-thread-list">
            {exported.threadParts.map((part, idx) => (
              <div key={idx} className="studio-thread-part">
                <div>{part}</div>
                <span className="studio-thread-count">
                  {part.length}/280 chars
                </span>
              </div>
            ))}
          </div>
        ) : (
          <pre className="studio-preview-pre">{exported.content}</pre>
        )}
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            onClick={() => {
              void navigator.clipboard
                ?.writeText(exported.content)
                .then(() => setNotice("Copied export content."));
            }}
          >
            <Copy size={14} aria-hidden="true" />
            Copy
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() =>
              downloadTextFile(
                exported.filename,
                exported.mimeType,
                exported.content,
              )
            }
          >
            <DownloadSimple size={14} aria-hidden="true" />
            Download
          </button>
          {canWrite && draft.status !== "archived" && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  const updated = StudioDraftRecord.parse(
                    await actions.execute(
                      "studio.draft.markExported",
                      { id: draft.id, expectedVersion: draft.version },
                      crypto.randomUUID(),
                    ),
                  );
                  setDraft(updated);
                  setNotice("Marked as exported.");
                  onChanged();
                } catch (err) {
                  setError(errorText(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Mark exported
            </button>
          )}
        </div>
        {notice && (
          <p className="studio-muted" role="status">
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}

function LearningRecordView({
  reference,
  actions,
  confirm,
  onChanged,
  onUnavailable,
}: RecordPageProps) {
  const [learning, setLearning] =
    useState<StudioLearningPromotionRecord | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const canRead = Boolean(actions?.permissions.includes("studio:read"));
  const canPromote = Boolean(
    actions?.permissions.includes("studio:promote") &&
      actions?.permissions.includes("memory:write"),
  );

  useEffect(() => {
    if (!actions || !canRead) return;
    let cancelled = false;
    setError("");
    void actions
      .execute("studio.learning.get", { id: reference.id })
      .then((res) => {
        if (!cancelled) {
          setLearning(StudioLearningPromotionRecord.parse(res));
          onUnavailable?.(false);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          if (isUnavailable(cause)) onUnavailable?.(true);
          setError(errorText(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, reference.id, onUnavailable]);

  if (!actions || !canRead) {
    return (
      <p className="module-status">
        Sign in with studio:read to view learning proposal.
      </p>
    );
  }
  if (error) {
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  }
  if (!learning) {
    return (
      <p className="module-status" role="status">
        Loading learning proposal…
      </p>
    );
  }

  return (
    <div className="studio-record">
      <div className="studio-card-head">
        <h2>{learning.title}</h2>
        <span className="badge">
          {PROMOTION_STATUS_LABELS[learning.status]}
        </span>
      </div>
      <p>{learning.body}</p>
      <dl className="property-list">
        <dt>Kind</dt>
        <dd>{learning.kind}</dd>
        <dt>Scope</dt>
        <dd>{learning.scopeLabel ?? learning.scopeKind}</dd>
        <dt>Proposed by</dt>
        <dd>
          {learning.proposedByKind} ({learning.proposedById})
        </dd>
        {learning.memoryEntryId && (
          <>
            <dt>Memory entry</dt>
            <dd>
              <code>{learning.memoryEntryId}</code>
            </dd>
          </>
        )}
        {learning.receiptKey && (
          <>
            <dt>Receipt key</dt>
            <dd>
              <code>{learning.receiptKey}</code>
            </dd>
          </>
        )}
      </dl>

      {learning.status === "proposed" && canPromote && (
        <div className="toolbar-actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm?.({
                  title: "Promote learning to Business Memory",
                  message: `Create an active ${learning.kind} memory entry from "${learning.title}"?`,
                  confirmLabel: "Promote",
                }))
              ) {
                return;
              }
              setBusy(true);
              setError("");
              try {
                const updated = StudioLearningPromotionRecord.parse(
                  await actions.execute(
                    "studio.learning.promote",
                    {
                      promotionId: learning.id,
                      expectedVersion: learning.version,
                    },
                    crypto.randomUUID(),
                  ),
                );
                setLearning(updated);
                onChanged();
              } catch (err) {
                setError(errorText(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Promote to Memory
          </button>
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm?.({
                  title: "Reject learning proposal",
                  message: `Reject "${learning.title}"?`,
                  confirmLabel: "Reject",
                  tone: "danger",
                }))
              ) {
                return;
              }
              setBusy(true);
              setError("");
              try {
                const updated = StudioLearningPromotionRecord.parse(
                  await actions.execute(
                    "studio.learning.reject",
                    {
                      id: learning.id,
                      expectedVersion: learning.version,
                    },
                    crypto.randomUUID(),
                  ),
                );
                setLearning(updated);
                onChanged();
              } catch (err) {
                setError(errorText(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

export const webModule = {
  manifest,
  title: "Studio",
  description:
    "Memory-grounded multi-channel drafting, editorial calendar, UTM link builder, manual export, and reviewed memory learnings.",
  icon: Megaphone,
  viewLabel: "Studio views",
  layout: "workspace",
  component: StudioPage,
  records: [
    {
      type: "draft",
      title: "Content draft",
      component: DraftRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("studio:read")) return null;
        const draft = StudioDraftRecord.parse(
          await actions.execute("studio.draft.get", { id: reference.id }),
        );
        return {
          title: draft.title,
          status: STATUS_LABELS[draft.status],
          subtitle: CHANNEL_LABELS[draft.channel],
        };
      },
    },
    {
      type: "learning",
      title: "Learning proposal",
      component: LearningRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("studio:read")) return null;
        const learning = StudioLearningPromotionRecord.parse(
          await actions.execute("studio.learning.get", { id: reference.id }),
        );
        return {
          title: learning.title,
          status: PROMOTION_STATUS_LABELS[learning.status],
          subtitle: learning.scopeLabel ?? learning.scopeKind,
        };
      },
    },
    {
      type: "publication",
      title: "Studio publication",
      component: PublicationRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("studio:read")) return null;
        const pub = StudioPublicationRecord.parse(
          await actions.execute("studio.publication.get", { id: reference.id }),
        );
        return {
          title: pub.payloadSnapshot.title,
          status: pub.status,
          subtitle: pub.batchTag ?? pub.pinnedExternalChannelId,
        };
      },
    },
  ],
} satisfies WebModule;
