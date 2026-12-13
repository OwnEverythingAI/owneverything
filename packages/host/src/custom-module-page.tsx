import "./custom-module-page.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CustomModuleRecordView,
  CustomModuleView,
  buildDemoCustomModules,
  interpolateCustomPrompt,
  type CustomModuleAgentAction,
  type CustomModuleField,
  type CustomModuleLayout,
  type CustomModuleSummary,
  type CustomModuleTone,
  type CustomRecordData,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ConfirmationRequest,
  type ModulePageProps,
} from "@owneverything/core/web";
import { AskAi } from "@owneverything/ui";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { BookOpen } from "@phosphor-icons/react/BookOpen";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Kanban } from "@phosphor-icons/react/Kanban";
import { Lightning } from "@phosphor-icons/react/Lightning";
import { ListBullets } from "@phosphor-icons/react/ListBullets";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Play } from "@phosphor-icons/react/Play";
import { Plus } from "@phosphor-icons/react/Plus";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { Table } from "@phosphor-icons/react/Table";
import { Trash } from "@phosphor-icons/react/Trash";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { X } from "@phosphor-icons/react/X";
import { iconForCustomModule } from "./custom-module-icons.ts";
import { LIVE_INVALIDATION_EVENT, type InvalidationHint } from "./live-sync.ts";
import { sanitizeExternalDeepLinkUrl } from "./records/external-links-section.tsx";
import { WorkspaceDialog } from "./shell/workspace-dialog.tsx";

const TONE_CLASS: Readonly<Record<CustomModuleTone, string>> = {
  gray: "label-gray",
  blue: "label-blue",
  purple: "label-purple",
  amber: "label-yellow",
  green: "label-green",
  red: "label-red",
};

function chipClass(tone?: CustomModuleTone): string {
  return `label-chip ${tone ? TONE_CLASS[tone] : "label-gray"}`;
}

function optionFor(
  field: CustomModuleField | undefined,
  value: unknown,
): { label: string; tone?: CustomModuleTone } | null {
  if (!field || typeof value !== "string") return null;
  const found = field.options?.find((o) => o.value === value);
  return found
    ? { label: found.label, ...(found.tone ? { tone: found.tone } : {}) }
    : { label: value };
}

export interface RecordFormDraft {
  editingId: string | null;
  expectedVersion: number | null;
  title: string;
  description: string;
  tagsText: string;
  sourceLabel: string;
  sourceUrl: string;
  data: Record<string, string | boolean | string[]>;
}

export function createEmptyDraft(
  module: CustomModuleView,
  initialStatus?: string,
): RecordFormDraft {
  const data: Record<string, string | boolean | string[]> = {};
  for (const field of module.fields) {
    if (field.type === "boolean") {
      data[field.key] = false;
    } else if (field.type === "multiselect") {
      data[field.key] = [];
    } else if (field.key === module.statusField && initialStatus) {
      data[field.key] = initialStatus;
    } else if (
      field.key === module.statusField &&
      field.options &&
      field.options.length > 0
    ) {
      data[field.key] = field.options[0]!.value;
    } else {
      data[field.key] = "";
    }
  }
  return {
    editingId: null,
    expectedVersion: null,
    title: "",
    description: "",
    tagsText: "",
    sourceLabel: "",
    sourceUrl: "",
    data,
  };
}

export function draftFromRecord(
  module: CustomModuleView,
  record: CustomModuleRecordView,
): RecordFormDraft {
  const data: Record<string, string | boolean | string[]> = {};
  for (const field of module.fields) {
    const raw = record.data[field.key];
    if (field.type === "boolean") {
      data[field.key] = Boolean(raw);
    } else if (field.type === "multiselect") {
      data[field.key] = Array.isArray(raw) ? raw.map(String) : [];
    } else if (raw === null || raw === undefined) {
      data[field.key] = "";
    } else {
      data[field.key] = String(raw);
    }
  }
  if (module.statusField && record.status && !data[module.statusField]) {
    data[module.statusField] = record.status;
  }
  return {
    editingId: record.id,
    expectedVersion: record.version,
    title: record.title,
    description: record.description,
    tagsText: record.tags.join(", "),
    sourceLabel: record.sourceLabel ?? "",
    sourceUrl: record.sourceUrl ?? "",
    data,
  };
}

export function serializeDraftData(
  module: Pick<CustomModuleView, "fields">,
  draft: RecordFormDraft,
): CustomRecordData {
  const result: CustomRecordData = {};
  for (const field of module.fields) {
    const raw = draft.data[field.key];
    if (field.type === "boolean") {
      result[field.key] = Boolean(raw);
    } else if (field.type === "multiselect") {
      const arr = Array.isArray(raw)
        ? raw.map((item) => item.trim()).filter(Boolean)
        : [];
      if (field.required && arr.length === 0) {
        throw new Error(`${field.label} requires at least one selection.`);
      }
      if (arr.length > 0) result[field.key] = arr;
    } else if (field.type === "number") {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text !== "") {
        const num = Number(text);
        if (!Number.isFinite(num)) {
          throw new Error(`${field.label} must be a valid number.`);
        }
        result[field.key] = num;
      }
    } else {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text !== "") result[field.key] = text;
    }
  }
  return result;
}

export function buildUpdateRecordDataPayload(
  module: Pick<CustomModuleView, "fields">,
  draft: RecordFormDraft,
): CustomRecordData {
  const present = serializeDraftData(module, draft);
  const result: CustomRecordData = { ...present };
  for (const field of module.fields) {
    if (!Object.prototype.hasOwnProperty.call(result, field.key)) {
      result[field.key] = field.type === "multiselect" ? [] : null;
    }
  }
  return result;
}

const AgentProfileItem = z.object({
  agentId: z.string(),
  displayName: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  slug: z.string().nullable().optional(),
  pausedAt: z.string().nullable().optional(),
});

export interface ActiveAgentOption {
  id: string;
  name: string;
}

export function parseActiveAgentProfiles(raw: unknown): ActiveAgentOption[] {
  const parsed = z.array(AgentProfileItem).safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data
    .filter((p) => !p.pausedAt)
    .map((p) => ({
      id: p.agentId,
      name:
        p.displayName?.trim() ||
        p.title?.trim() ||
        p.slug?.trim() ||
        p.agentId,
    }));
}

export function buildTriggerAgentRunPayload(
  agentId: string,
  promptContext: string,
): { agentId: string; promptContext: string } {
  return {
    agentId,
    promptContext,
  };
}

export function buildPlaybookMemoryEntryPayload(
  moduleSlug: string,
  playbook: NonNullable<CustomModuleView["playbook"]>,
): {
  kind: NonNullable<CustomModuleView["playbook"]>["category"];
  title: string;
  body: string;
  tags: string[];
} {
  return {
    kind: playbook.category,
    title: playbook.title,
    body: playbook.body,
    tags: [moduleSlug, "custom-module"],
  };
}

function MultiselectCustomInput({
  label,
  placeholder,
  values,
  onChange,
}: {
  label: string;
  placeholder?: string | undefined;
  values: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const [text, setText] = useState(() => values.join(", "));
  return (
    <input
      type="text"
      aria-label={label}
      placeholder={placeholder ?? "Comma-separated values"}
      value={text}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const deduped: string[] = [];
        for (const part of raw.split(",")) {
          const trimmed = part.trim();
          if (trimmed && !deduped.includes(trimmed)) {
            deduped.push(trimmed);
          }
        }
        onChange(deduped);
      }}
    />
  );
}

export async function confirmWithFallback(
  confirm: ModulePageProps["confirm"],
  request: ConfirmationRequest,
): Promise<boolean> {
  if (confirm) {
    return confirm(request);
  }
  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    return Boolean(window.confirm(`${request.title}\n\n${request.message}`));
  }
  return false;
}

export interface CustomModulePageProps extends ModulePageProps {
  readonly summary: CustomModuleSummary;
  readonly initialModule?: CustomModuleView;
  readonly initialRecords?: readonly CustomModuleRecordView[];
  readonly initialFormDraft?: RecordFormDraft;
}

export function CustomModulePage({
  summary,
  initialModule,
  initialRecords,
  initialFormDraft,
  actions,
  Dialog = WorkspaceDialog,
  confirm,
  navigation,
  viewState,
}: CustomModulePageProps) {
  const demoSeed = useMemo(() => buildDemoCustomModules(), []);
  const [fallbackTimestamps] = useState(() => {
    const now = new Date().toISOString();
    return { createdAt: now, updatedAt: now };
  });
  const initialDemoModule = useMemo(
    () =>
      initialModule ??
      demoSeed.modules.find((m) => m.slug === summary.slug) ?? {
        ...summary,
        fields: [],
        agentActions: [],
        playbook: null,
        automationTemplate: null,
        recordCount: 0,
        version: 1,
        ...fallbackTimestamps,
      },
    [demoSeed, initialModule, summary, fallbackTimestamps],
  );
  const initialDemoModuleRef = useRef(initialDemoModule);
  initialDemoModuleRef.current = initialDemoModule;
  const initialRecordsRef = useRef(initialRecords);
  initialRecordsRef.current = initialRecords;

  const [moduleDef, setModuleDef] = useState<CustomModuleView | null>(
    actions ? (initialModule ?? null) : initialDemoModule,
  );
  const [records, setRecords] = useState<CustomModuleRecordView[]>(() =>
    initialRecords
      ? [...initialRecords]
      : actions
        ? []
        : demoSeed.records.filter((r) => r.moduleSlug === summary.slug),
  );
  const [loading, setLoading] = useState(
    Boolean(actions) && !(initialModule && initialRecords),
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useState<CustomModuleLayout>(summary.defaultLayout);
  const [busyRecordId, setBusyRecordId] = useState<string | null>(null);

  // Record create / edit dialog
  const [formDraft, setFormDraft] = useState<RecordFormDraft | null>(
    initialFormDraft ?? null,
  );
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const formDialogRef = useRef<HTMLDialogElement>(null);

  // Run agent / Ask AI dialog
  const [agentTarget, setAgentTarget] = useState<{
    record: CustomModuleRecordView;
    action: CustomModuleAgentAction;
  } | null>(null);
  const [agentProfiles, setAgentProfiles] = useState<ActiveAgentOption[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [triggeringAgent, setTriggeringAgent] = useState(false);
  const [agentError, setAgentError] = useState("");
  const agentDialogRef = useRef<HTMLDialogElement>(null);

  // Playbook save state
  const [savingPlaybook, setSavingPlaybook] = useState(false);

  const canWrite = !actions || actions.permissions.includes("custom-module:write");
  const canSaveMemory = Boolean(actions?.permissions.includes("memory:write"));
  const canTriggerAgents = Boolean(
    actions?.permissions.includes("agents:manage"),
  );

  useEffect(() => {
    if (actions) return;
    const demoMod = initialDemoModuleRef.current;
    const seedRecs = initialRecordsRef.current;
    setModuleDef(demoMod);
    setRecords(
      seedRecs
        ? [...seedRecs]
        : demoSeed.records.filter((r) => r.moduleSlug === summary.slug),
    );
    setLayout(demoMod.defaultLayout);
    setLoading(false);
  }, [actions, summary.slug, initialModule, initialRecords, demoSeed]);

  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    Promise.all([
      actions.execute("workspace.customModule.get", { slug: summary.slug }),
      actions.execute("workspace.customModule.record.list", {
        moduleSlug: summary.slug,
        limit: 100,
      }),
    ])
      .then(([rawMod, rawRecs]) => {
        if (cancelled) return;
        const parsedMod = CustomModuleView.parse(rawMod);
        const parsedRecs = z.array(CustomModuleRecordView).parse(rawRecs);
        setModuleDef(parsedMod);
        setRecords(parsedRecs);
        setLayout((current) => current || parsedMod.defaultLayout);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, summary.slug, refreshTick]);

  useEffect(() => {
    if (!actions || typeof window === "undefined") return;
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<InvalidationHint | undefined>).detail;
      if (!detail || detail.module === "workspace") {
        setRefreshTick((t) => t + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [actions]);

  useEffect(() => {
    const node = formDialogRef.current;
    if (!formDraft) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [formDraft]);

  useEffect(() => {
    const node = agentDialogRef.current;
    if (!agentTarget) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    let cancelled = false;
    if (actions && canTriggerAgents) {
      actions
        .execute("agents.profile.list", {})
        .then((raw) => {
          if (cancelled) return;
          const active = parseActiveAgentProfiles(raw);
          setAgentProfiles(active);
          setSelectedAgentId((current) =>
            current && active.some((a) => a.id === current)
              ? current
              : (active[0]?.id ?? ""),
          );
        })
        .catch(() => {
          if (!cancelled) {
            setAgentProfiles([]);
            setSelectedAgentId("");
          }
        });
    }
    return () => {
      cancelled = true;
      if (node?.open) node.close();
    };
  }, [agentTarget, actions, canTriggerAgents]);

  const activeModule = moduleDef ?? initialDemoModule;
  const statusFieldDef = useMemo(
    () =>
      activeModule.statusField
        ? activeModule.fields.find((f) => f.key === activeModule.statusField)
        : undefined,
    [activeModule],
  );
  const statusOptions = statusFieldDef?.options ?? [];

  const rawView = viewState?.value["view"];
  const activeTab = rawView === "setup" ? "setup" : "records";
  const statusFilter =
    typeof viewState?.value["status"] === "string"
      ? viewState.value["status"]
      : "all";

  function setStatusFilter(next: string) {
    viewState?.replace(
      next === "all" ? {} : { status: next },
    );
    navigation?.close();
  }

  function openSetupTab() {
    viewState?.replace({ view: "setup" });
    navigation?.close();
  }

  const countByStatus = useMemo(() => {
    const counts = new Map<string, number>();
    for (const rec of records) {
      if (rec.status) counts.set(rec.status, (counts.get(rec.status) ?? 0) + 1);
    }
    return counts;
  }, [records]);

  const filteredRecords = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return records.filter((rec) => {
      if (statusFilter !== "all" && rec.status !== statusFilter) return false;
      if (!needle) return true;
      return (
        rec.title.toLowerCase().includes(needle) ||
        rec.description.toLowerCase().includes(needle) ||
        rec.key.toLowerCase().includes(needle) ||
        rec.tags.some((t) => t.toLowerCase().includes(needle)) ||
        (rec.sourceLabel?.toLowerCase().includes(needle) ?? false)
      );
    });
  }, [records, statusFilter, query]);

  const ModuleIcon = iconForCustomModule(activeModule.icon);

  async function saveRecord() {
    if (!canWrite || !formDraft || formSaving) return;
    if (!formDraft.title.trim()) {
      setFormError("Title is required.");
      return;
    }
    let data: CustomRecordData;
    try {
      data = serializeDraftData(activeModule, formDraft);
    } catch (cause) {
      setFormError(errorText(cause));
      return;
    }
    const tags = formDraft.tagsText
      .split(",")
      .map((t) => t.trim().replace(/^#+/, "").toLowerCase())
      .filter(Boolean);
    const statusValue = activeModule.statusField
      ? typeof data[activeModule.statusField] === "string"
        ? (data[activeModule.statusField] as string)
        : null
      : null;

    // Local demo mode: update in-memory state cleanly.
    if (!actions) {
      const now = new Date().toISOString();
      if (formDraft.editingId) {
        setRecords((prev) =>
          prev.map((item) =>
            item.id === formDraft.editingId
              ? {
                  ...item,
                  title: formDraft.title.trim(),
                  description: formDraft.description.trim(),
                  status: statusValue,
                  data,
                  tags,
                  sourceLabel: formDraft.sourceLabel.trim() || null,
                  sourceUrl: formDraft.sourceUrl.trim() || null,
                  version: item.version + 1,
                  updatedAt: now,
                }
              : item,
          ),
        );
        setNotice("Updated in local demo preview (changes are temporary).");
      } else {
        const nextNum = records.length + 1;
        const created: CustomModuleRecordView = {
          id: `demo-${Date.now()}`,
          moduleId: activeModule.id,
          moduleSlug: activeModule.slug,
          key: `${activeModule.keyPrefix}-${nextNum}`,
          title: formDraft.title.trim(),
          description: formDraft.description.trim(),
          status: statusValue,
          data,
          tags,
          sourceLabel: formDraft.sourceLabel.trim() || "Demo Workspace",
          sourceUrl: formDraft.sourceUrl.trim() || null,
          createdBy: null,
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        setRecords((prev) => [created, ...prev]);
        setNotice(
          `Added ${created.key} in local demo preview (changes are temporary).`,
        );
      }
      setFormDraft(null);
      setFormError("");
      return;
    }

    setFormSaving(true);
    setFormError("");
    try {
      if (formDraft.editingId && formDraft.expectedVersion !== null) {
        const updateData = buildUpdateRecordDataPayload(activeModule, formDraft);
        const updated = CustomModuleRecordView.parse(
          await actions.execute(
            "workspace.customModule.record.update",
            {
              moduleSlug: activeModule.slug,
              id: formDraft.editingId,
              expectedVersion: formDraft.expectedVersion,
              title: formDraft.title.trim(),
              description: formDraft.description.trim(),
              status: statusValue,
              data: updateData,
              tags,
              sourceLabel: formDraft.sourceLabel.trim() || null,
              sourceUrl: formDraft.sourceUrl.trim() || null,
            },
            crypto.randomUUID(),
          ),
        );
        setRecords((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setNotice(`Saved ${updated.key}.`);
      } else {
        const created = CustomModuleRecordView.parse(
          await actions.execute(
            "workspace.customModule.record.create",
            {
              moduleSlug: activeModule.slug,
              title: formDraft.title.trim(),
              description: formDraft.description.trim(),
              status: statusValue,
              data,
              tags,
              sourceLabel: formDraft.sourceLabel.trim() || null,
              sourceUrl: formDraft.sourceUrl.trim() || null,
            },
            crypto.randomUUID(),
          ),
        );
        setRecords((prev) => [created, ...prev]);
        setNotice(`Created ${created.key}.`);
      }
      setFormDraft(null);
    } catch (cause) {
      setFormError(errorText(cause));
    } finally {
      setFormSaving(false);
    }
  }

  async function quickChangeStatus(
    record: CustomModuleRecordView,
    nextStatus: string,
  ) {
    if (!canWrite || busyRecordId) return;
    if (!actions) {
      setRecords((prev) =>
        prev.map((item) =>
          item.id === record.id
            ? {
                ...item,
                status: nextStatus,
                data: activeModule.statusField
                  ? { ...item.data, [activeModule.statusField]: nextStatus }
                  : item.data,
                version: item.version + 1,
                updatedAt: new Date().toISOString(),
              }
            : item,
        ),
      );
      return;
    }
    setBusyRecordId(record.id);
    setError("");
    try {
      const updated = CustomModuleRecordView.parse(
        await actions.execute(
          "workspace.customModule.record.update",
          {
            moduleSlug: activeModule.slug,
            id: record.id,
            expectedVersion: record.version,
            status: nextStatus,
          },
          crypto.randomUUID(),
        ),
      );
      setRecords((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyRecordId(null);
    }
  }

  async function deleteRecord(record: CustomModuleRecordView) {
    if (!canWrite || busyRecordId) return;
    const confirmed = await confirmWithFallback(confirm, {
      title: `Delete ${record.key}?`,
      message: `"${record.title}" will be permanently removed from ${activeModule.name}.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!confirmed) return;
    if (!actions) {
      setRecords((prev) => prev.filter((item) => item.id !== record.id));
      setNotice(`Removed ${record.key} from local demo preview.`);
      return;
    }
    setBusyRecordId(record.id);
    setError("");
    try {
      await actions.execute(
        "workspace.customModule.record.delete",
        {
          moduleSlug: activeModule.slug,
          id: record.id,
          expectedVersion: record.version,
        },
        crypto.randomUUID(),
      );
      setRecords((prev) => prev.filter((item) => item.id !== record.id));
      setNotice(`Deleted ${record.key}.`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyRecordId(null);
    }
  }

  async function triggerAutonomousAgent() {
    if (!actions || !agentTarget || !selectedAgentId || triggeringAgent) return;
    setTriggeringAgent(true);
    setAgentError("");
    try {
      const goal = interpolateCustomPrompt(
        agentTarget.action.promptTemplate,
        agentTarget.record,
        activeModule,
      );
      await actions.execute(
        "agents.run.trigger",
        buildTriggerAgentRunPayload(selectedAgentId, goal),
        crypto.randomUUID(),
      );
      setAgentTarget(null);
      setNotice(
        `Queued autonomous agent run for ${agentTarget.record.key} (${agentTarget.action.label}).`,
      );
    } catch (cause) {
      setAgentError(errorText(cause));
    } finally {
      setTriggeringAgent(false);
    }
  }

  async function savePlaybookToMemory() {
    if (!actions || !activeModule.playbook || savingPlaybook) return;
    setSavingPlaybook(true);
    setError("");
    try {
      await actions.execute(
        "memory.entry.create",
        buildPlaybookMemoryEntryPayload(
          activeModule.slug,
          activeModule.playbook,
        ),
        crypto.randomUUID(),
      );
      setNotice(
        `Saved "${activeModule.playbook.title}" into Business Memory.`,
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSavingPlaybook(false);
    }
  }

  const nav = (
    <nav className="side-nav-group" aria-label={`${activeModule.name} views`}>
      <p className="side-nav-label">Views</p>
      <button
        type="button"
        className="side-nav-item"
        aria-current={
          activeTab === "records" && statusFilter === "all" ? "page" : undefined
        }
        onClick={() => setStatusFilter("all")}
      >
        <ModuleIcon size={16} aria-hidden="true" />
        <span>All {activeModule.name.toLowerCase()}</span>
        <span className="side-nav-count">{records.length}</span>
      </button>
      {statusOptions.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className="side-nav-item"
          aria-current={
            activeTab === "records" && statusFilter === opt.value
              ? "page"
              : undefined
          }
          onClick={() => setStatusFilter(opt.value)}
        >
          <ListBullets size={16} aria-hidden="true" />
          <span>{opt.label}</span>
          <span className="side-nav-count">
            {countByStatus.get(opt.value) ?? 0}
          </span>
        </button>
      ))}
      <div className="side-nav-group">
        <p className="side-nav-label">Module</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={activeTab === "setup" ? "page" : undefined}
          onClick={openSetupTab}
        >
          <BookOpen size={16} aria-hidden="true" />
          <span>Playbook &amp; MCP</span>
        </button>
      </div>
    </nav>
  );

  const secondaryCardFields = activeModule.fields.filter(
    (f) => f.key !== activeModule.statusField && f.showInCard,
  );

  const interpolatedPrompt = agentTarget
    ? interpolateCustomPrompt(
        agentTarget.action.promptTemplate,
        agentTarget.record,
        activeModule,
      )
    : "";

  return (
    <section
      className="module-page custom-mod-page"
      aria-labelledby="custom-mod-title"
    >
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="custom-mod-title">
            {activeTab === "setup" ? "Playbook & MCP" : activeModule.name}
          </h1>
          {activeTab === "records" && (
            <span className="count">{filteredRecords.length}</span>
          )}
        </div>
        <div className="toolbar-actions">
          {actions && (
            <button
              type="button"
              className="quiet"
              aria-busy={loading}
              onClick={() => setRefreshTick((t) => t + 1)}
            >
              Refresh
            </button>
          )}
          {canWrite && activeTab === "records" && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setFormError("");
                setFormDraft(
                  createEmptyDraft(
                    activeModule,
                    statusFilter === "all" ? undefined : statusFilter,
                  ),
                );
              }}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New {activeModule.singularName}
            </button>
          )}
        </div>
      </header>
      {activeModule.description && (
        <p className="view-description">{activeModule.description}</p>
      )}

      {activeTab === "records" && (
        <>
          <div className="view-toolbar">
            <div className="view-toolbar-group">
              <label className="search">
                <MagnifyingGlass size={15} aria-hidden="true" />
                <input
                  type="search"
                  aria-label={`Search ${activeModule.name}`}
                  placeholder={`Search ${activeModule.name.toLowerCase()}…`}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            </div>
            <div className="view-toolbar-group">
              <div className="segmented" role="group" aria-label="View layout">
                <button
                  type="button"
                  aria-pressed={layout === "cards"}
                  onClick={() => setLayout("cards")}
                >
                  <SquaresFour size={14} aria-hidden="true" /> Cards
                </button>
                {statusOptions.length > 0 && (
                  <button
                    type="button"
                    aria-pressed={layout === "board"}
                    onClick={() => setLayout("board")}
                  >
                    <Kanban size={14} aria-hidden="true" /> Board
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={layout === "table"}
                  onClick={() => setLayout("table")}
                >
                  <Table size={14} aria-hidden="true" /> Table
                </button>
              </div>
            </div>
          </div>

          {statusOptions.length > 0 && layout !== "board" && (
            <div
              className="custom-mod-status-pills"
              role="group"
              aria-label="Filter by status"
            >
              <button
                type="button"
                className={`custom-mod-pill${statusFilter === "all" ? " is-active" : ""}`}
                aria-pressed={statusFilter === "all"}
                onClick={() => setStatusFilter("all")}
              >
                <span>All</span>
                <span className="custom-mod-pill-count">{records.length}</span>
              </button>
              {statusOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`custom-mod-pill${statusFilter === opt.value ? " is-active" : ""}`}
                  aria-pressed={statusFilter === opt.value}
                  onClick={() => setStatusFilter(opt.value)}
                >
                  <span>{opt.label}</span>
                  <span className="custom-mod-pill-count">
                    {countByStatus.get(opt.value) ?? 0}
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="notice danger">
          <WarningCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          <CheckCircle size={16} aria-hidden="true" />
          <span>{notice}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss"
            onClick={() => setNotice("")}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </p>
      )}

      <div
        className={
          activeTab === "setup" || layout === "cards"
            ? "view-body reading"
            : "view-body"
        }
      >
        {loading ? (
          <p role="status" className="module-status">
            Loading {activeModule.name}…
          </p>
        ) : activeTab === "setup" ? (
          <>
            {activeModule.playbook && (
              <section className="module-section">
                <div className="module-section-heading">
                  <div>
                    <h2>Bundled Business Memory playbook</h2>
                    <p>
                      Teaches teammates and AI clients when and how to use{" "}
                      {activeModule.name}.
                    </p>
                  </div>
                  {canSaveMemory && (
                    <button
                      type="button"
                      className="primary"
                      aria-busy={savingPlaybook}
                      onClick={() => void savePlaybookToMemory()}
                    >
                      <BookOpen size={14} aria-hidden="true" />
                      {savingPlaybook
                        ? "Saving…"
                        : "Save to Business Memory"}
                    </button>
                  )}
                </div>
                <p>
                  <strong>{activeModule.playbook.title}</strong>{" "}
                  <span className="badge">{activeModule.playbook.category}</span>
                </p>
                <p className="custom-mod-playbook-body">
                  {activeModule.playbook.body}
                </p>
              </section>
            )}

            {activeModule.automationTemplate && (
              <section className="module-section">
                <div className="module-section-heading">
                  <div>
                    <h2>Recommended automation</h2>
                    <p>{activeModule.automationTemplate.description}</p>
                  </div>
                  <a href="/automations" className="button-link quiet">
                    <Lightning size={14} aria-hidden="true" />
                    Open Automations
                  </a>
                </div>
                <dl className="record-properties">
                  <dt>Template</dt>
                  <dd>{activeModule.automationTemplate.name}</dd>
                  <dt>Event</dt>
                  <dd>
                    <code>workspace.customRecord.changed</code>
                  </dd>
                  <dt>Suggested action</dt>
                  <dd>
                    <code>{activeModule.automationTemplate.actionHint}</code>
                  </dd>
                </dl>
              </section>
            )}

            <section className="module-section">
              <div className="module-section-heading">
                <div>
                  <h2>MCP tools &amp; schema</h2>
                  <p>
                    Connected AI clients and Autonomous Agents interact with{" "}
                    <code>{activeModule.slug}</code> through the workspace MCP
                    endpoint using these typed actions.
                  </p>
                </div>
              </div>
              <ul className="custom-mod-mcp-list">
                <li>
                  <code>workspace_customModule_record_list</code>
                  <span>
                    List items with <code>moduleSlug: "{activeModule.slug}"</code>{" "}
                    and optional <code>status</code>, <code>tag</code>, or{" "}
                    <code>search</code>.
                  </span>
                </li>
                <li>
                  <code>workspace_customModule_record_create</code>
                  <span>
                    Create a new {activeModule.singularName.toLowerCase()} with
                    validated fields and sequential{" "}
                    <code>{activeModule.keyPrefix}-N</code> key.
                  </span>
                </li>
                <li>
                  <code>workspace_customModule_record_update</code>
                  <span>
                    Update status, fields, or description with optimistic{" "}
                    <code>expectedVersion</code>.
                  </span>
                </li>
              </ul>
            </section>
          </>
        ) : filteredRecords.length === 0 ? (
          <div className="empty-state">
            <ModuleIcon size={22} aria-hidden="true" />
            <h2>
              {query.trim() || statusFilter !== "all"
                ? `No matching ${activeModule.name.toLowerCase()}`
                : `No ${activeModule.name.toLowerCase()} yet`}
            </h2>
            <p>
              {query.trim() || statusFilter !== "all"
                ? "Try clearing your search or status filter."
                : `Add the first ${activeModule.singularName.toLowerCase()} here, or let a connected AI client log one over MCP.`}
            </p>
            {canWrite && (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setFormError("");
                  setFormDraft(createEmptyDraft(activeModule));
                }}
              >
                <Plus size={14} weight="bold" aria-hidden="true" />
                New {activeModule.singularName}
              </button>
            )}
          </div>
        ) : layout === "cards" ? (
          <ul className="custom-mod-cards" aria-label={activeModule.name}>
            {filteredRecords.map((rec) => {
              const statusOpt = optionFor(statusFieldDef, rec.status);
              const safeSourceUrl = sanitizeExternalDeepLinkUrl(rec.sourceUrl);
              return (
                <li key={rec.id}>
                  <article className="custom-mod-card" data-record-key={rec.key}>
                    <div className="custom-mod-card-top">
                      <div className="custom-mod-card-main">
                        <div className="custom-mod-card-meta">
                          <span className="custom-mod-key">{rec.key}</span>
                          {statusOpt && (
                            <span className={chipClass(statusOpt.tone)}>
                              {statusOpt.label}
                            </span>
                          )}
                          {secondaryCardFields.map((field) => {
                            const val = rec.data[field.key];
                            if (val === undefined || val === null || val === "") {
                              return null;
                            }
                            if (field.type === "select") {
                              const opt = optionFor(field, val);
                              return opt ? (
                                <span
                                  key={field.key}
                                  className={chipClass(opt.tone)}
                                >
                                  {opt.label}
                                </span>
                              ) : null;
                            }
                            if (field.type === "url") {
                              const rawUrl = String(val);
                              const safeUrl = sanitizeExternalDeepLinkUrl(rawUrl);
                              return (
                                <span key={field.key} className="badge">
                                  {field.label}:{" "}
                                  {safeUrl ? (
                                    <a
                                      href={safeUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      {rawUrl}
                                    </a>
                                  ) : (
                                    rawUrl
                                  )}
                                </span>
                              );
                            }
                            return (
                              <span key={field.key} className="badge">
                                {field.label}:{" "}
                                {Array.isArray(val) ? val.join(", ") : String(val)}
                              </span>
                            );
                          })}
                          {rec.sourceLabel && (
                            <span className="badge">{rec.sourceLabel}</span>
                          )}
                          <time dateTime={rec.updatedAt}>
                            {formatDateTime(rec.updatedAt)}
                          </time>
                        </div>

                        <h2 className="custom-mod-card-title">{rec.title}</h2>
                        {rec.description && (
                          <p className="custom-mod-card-desc">
                            {rec.description}
                          </p>
                        )}
                        {rec.tags.length > 0 && (
                          <div className="custom-mod-tags">
                            {rec.tags.map((tag) => (
                              <span key={tag} className="custom-mod-tag">
                                #{tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="custom-mod-card-actions">
                        {rec.sourceUrl &&
                          (safeSourceUrl ? (
                            <a
                              href={safeSourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="button-link quiet"
                            >
                              <ArrowSquareOut size={14} aria-hidden="true" />
                              Source
                            </a>
                          ) : (
                            <span className="badge">{rec.sourceUrl}</span>
                          ))}
                        {activeModule.agentActions.map((act, idx) => (
                          <button
                            key={act.id}
                            type="button"
                            className={idx === 0 ? "primary" : "quiet"}
                            onClick={() => {
                              setAgentError("");
                              setAgentTarget({ record: rec, action: act });
                            }}
                          >
                            {idx === 0 ? (
                              <Play size={13} weight="fill" aria-hidden="true" />
                            ) : (
                              <Sparkle size={14} aria-hidden="true" />
                            )}
                            {act.label}
                          </button>
                        ))}
                        {canWrite && statusOptions.length > 0 && (
                          <select
                            className="quiet"
                            aria-label={`Change status for ${rec.key}`}
                            value={rec.status ?? ""}
                            disabled={busyRecordId === rec.id}
                            onChange={(e) =>
                              void quickChangeStatus(rec, e.target.value)
                            }
                          >
                            {statusOptions.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        )}
                        {canWrite && (
                          <>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Edit ${rec.key}`}
                              title="Edit"
                              onClick={() => {
                                setFormError("");
                                setFormDraft(draftFromRecord(activeModule, rec));
                              }}
                            >
                              <PencilSimple size={15} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Delete ${rec.key}`}
                              title="Delete"
                              disabled={busyRecordId === rec.id}
                              onClick={() => void deleteRecord(rec)}
                            >
                              <Trash size={15} aria-hidden="true" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </article>
                </li>
              );
            })}
          </ul>
        ) : layout === "board" && statusOptions.length > 0 ? (
          <div className="board" aria-label={`${activeModule.name} board`}>
            {statusOptions.map((opt) => {
              const colItems = filteredRecords.filter(
                (rec) => rec.status === opt.value,
              );
              return (
                <section key={opt.value} className="board-column">
                  <header className="column-heading">
                    <span className={chipClass(opt.tone)}>{opt.label}</span>
                    <span className="count">{colItems.length}</span>
                    {canWrite && (
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Add ${activeModule.singularName} in ${opt.label}`}
                        onClick={() => {
                          setFormError("");
                          setFormDraft(createEmptyDraft(activeModule, opt.value));
                        }}
                      >
                        <Plus size={14} aria-hidden="true" />
                      </button>
                    )}
                  </header>
                  {colItems.map((rec) => (
                    <article key={rec.id} className="custom-mod-board-card">
                      <div className="custom-mod-card-meta">
                        <span className="custom-mod-key">{rec.key}</span>
                        {secondaryCardFields.map((field) => {
                          const val = rec.data[field.key];
                          if (field.type === "select" && typeof val === "string") {
                            const o = optionFor(field, val);
                            return o ? (
                              <span key={field.key} className={chipClass(o.tone)}>
                                {o.label}
                              </span>
                            ) : null;
                          }
                          return null;
                        })}
                      </div>
                      <h3 className="custom-mod-board-card-title">{rec.title}</h3>
                      {rec.tags.length > 0 && (
                        <div className="custom-mod-tags">
                          {rec.tags.slice(0, 3).map((tag) => (
                            <span key={tag} className="custom-mod-tag">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="custom-mod-board-card-footer">
                        {canWrite ? (
                          <select
                            className="quiet"
                            aria-label={`Move ${rec.key}`}
                            value={rec.status ?? ""}
                            disabled={busyRecordId === rec.id}
                            onChange={(e) =>
                              void quickChangeStatus(rec, e.target.value)
                            }
                          >
                            {statusOptions.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span />
                        )}
                        {activeModule.agentActions[0] && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => {
                              setAgentError("");
                              setAgentTarget({
                                record: rec,
                                action: activeModule.agentActions[0]!,
                              });
                            }}
                          >
                            <Play size={12} weight="fill" aria-hidden="true" />
                            {activeModule.agentActions[0].label}
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </section>
              );
            })}
          </div>
        ) : (
          <table className="list-table">
            <thead>
              <tr>
                <th>Key</th>
                <th>Title</th>
                {statusFieldDef && <th>{statusFieldDef.label}</th>}
                {secondaryCardFields.map((field) => (
                  <th key={field.key} className="col-optional">
                    {field.label}
                  </th>
                ))}
                <th className="col-optional">Updated</th>
                {canWrite && (
                  <th className="actions-col">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {filteredRecords.map((rec) => {
                const statusOpt = optionFor(statusFieldDef, rec.status);
                return (
                  <tr key={rec.id}>
                    <td>
                      <span className="custom-mod-key">{rec.key}</span>
                    </td>
                    <td>
                      {canWrite ? (
                        <button
                          type="button"
                          className="record-link"
                          onClick={() => {
                            setFormError("");
                            setFormDraft(draftFromRecord(activeModule, rec));
                          }}
                        >
                          <span>{rec.title}</span>
                        </button>
                      ) : (
                        <span>{rec.title}</span>
                      )}
                    </td>
                    {statusFieldDef && (
                      <td>
                        {statusOpt ? (
                          <span className={chipClass(statusOpt.tone)}>
                            {statusOpt.label}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                    )}
                    {secondaryCardFields.map((field) => {
                      const val = rec.data[field.key];
                      const opt =
                        field.type === "select" ? optionFor(field, val) : null;
                      if (field.type === "url" && typeof val === "string" && val.trim()) {
                        const safeUrl = sanitizeExternalDeepLinkUrl(val);
                        return (
                          <td key={field.key} className="col-optional">
                            {safeUrl ? (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {val}
                              </a>
                            ) : (
                              val
                            )}
                          </td>
                        );
                      }
                      return (
                        <td key={field.key} className="col-optional">
                          {opt ? (
                            <span className={chipClass(opt.tone)}>
                              {opt.label}
                            </span>
                          ) : val !== undefined && val !== null && val !== "" ? (
                            Array.isArray(val) ? (
                              val.join(", ")
                            ) : (
                              String(val)
                            )
                          ) : (
                            "—"
                          )}
                        </td>
                      );
                    })}
                    <td className="col-optional">
                      <time dateTime={rec.updatedAt}>
                        {formatDateTime(rec.updatedAt)}
                      </time>
                    </td>
                    {canWrite && (
                      <td className="actions-col">
                        {activeModule.agentActions[0] && (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`${activeModule.agentActions[0].label} for ${rec.key}`}
                            title={activeModule.agentActions[0].label}
                            onClick={() => {
                              setAgentError("");
                              setAgentTarget({
                                record: rec,
                                action: activeModule.agentActions[0]!,
                              });
                            }}
                          >
                            <Play size={14} aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Delete ${rec.key}`}
                          title="Delete"
                          onClick={() => void deleteRecord(rec)}
                        >
                          <Trash size={14} aria-hidden="true" />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Create / Edit Record Dialog */}
      {canWrite && formDraft && (
        <Dialog
          ref={formDialogRef}
          aria-labelledby="custom-mod-record-dialog-title"
          aria-busy={formSaving}
          onClose={() => {
            if (!formSaving) {
              setFormDraft(null);
              setFormError("");
            }
          }}
        >
          <h2 id="custom-mod-record-dialog-title">
            {formDraft.editingId
              ? `Edit ${activeModule.singularName}`
              : `New ${activeModule.singularName}`}
          </h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void saveRecord();
            }}
          >
            <fieldset className="record-fields" disabled={formSaving}>
              <label>
                <span>Title</span>
                <input
                  type="text"
                  required
                  value={formDraft.title}
                  placeholder={`Concise ${activeModule.singularName.toLowerCase()} title`}
                  onChange={(e) =>
                    setFormDraft((prev) =>
                      prev ? { ...prev, title: e.target.value } : prev,
                    )
                  }
                />
              </label>

              <label>
                <span>Description</span>
                <textarea
                  rows={3}
                  value={formDraft.description}
                  placeholder="Context, rationale, or acceptance notes…"
                  onChange={(e) =>
                    setFormDraft((prev) =>
                      prev ? { ...prev, description: e.target.value } : prev,
                    )
                  }
                />
              </label>

              {activeModule.fields.map((field) => {
                const value = formDraft.data[field.key];
                if (field.type === "select") {
                  return (
                    <label key={field.key}>
                      <span>{field.label}</span>
                      <select
                        required={field.required}
                        value={typeof value === "string" ? value : ""}
                        onChange={(e) =>
                          setFormDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  data: {
                                    ...prev.data,
                                    [field.key]: e.target.value,
                                  },
                                }
                              : prev,
                          )
                        }
                      >
                        {!field.required && <option value="">None</option>}
                        {(field.options ?? []).map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                }
                if (field.type === "multiselect") {
                  const selected = Array.isArray(value) ? value : [];
                  const options = field.options ?? [];
                  return (
                    <fieldset
                      key={field.key}
                      className="custom-mod-multiselect"
                    >
                      <legend>{field.label}</legend>
                      {options.length > 0 ? (
                        <div className="custom-mod-multiselect-options">
                          {options.map((opt) => (
                            <label key={opt.value} className="checkbox-label">
                              <input
                                type="checkbox"
                                checked={selected.includes(opt.value)}
                                onChange={(e) =>
                                  setFormDraft((prev) => {
                                    if (!prev) return prev;
                                    const prevRaw = prev.data[field.key];
                                    const current = Array.isArray(prevRaw)
                                      ? prevRaw
                                      : [];
                                    const next = e.target.checked
                                      ? current.includes(opt.value)
                                        ? current
                                        : [...current, opt.value]
                                      : current.filter((v) => v !== opt.value);
                                    return {
                                      ...prev,
                                      data: {
                                        ...prev.data,
                                        [field.key]: next,
                                      },
                                    };
                                  })
                                }
                              />
                              <span>{opt.label}</span>
                            </label>
                          ))}
                        </div>
                      ) : (
                        <MultiselectCustomInput
                          label={field.label}
                          placeholder={field.placeholder}
                          values={selected}
                          onChange={(next) =>
                            setFormDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    data: {
                                      ...prev.data,
                                      [field.key]: next,
                                    },
                                  }
                                : prev,
                            )
                          }
                        />
                      )}
                    </fieldset>
                  );
                }
                if (field.type === "boolean") {
                  return (
                    <label key={field.key} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={Boolean(value)}
                        onChange={(e) =>
                          setFormDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  data: {
                                    ...prev.data,
                                    [field.key]: e.target.checked,
                                  },
                                }
                              : prev,
                          )
                        }
                      />
                      <span>{field.label}</span>
                    </label>
                  );
                }
                if (field.type === "longtext") {
                  return (
                    <label key={field.key}>
                      <span>{field.label}</span>
                      <textarea
                        rows={3}
                        required={field.required}
                        placeholder={field.placeholder}
                        value={typeof value === "string" ? value : ""}
                        onChange={(e) =>
                          setFormDraft((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  data: {
                                    ...prev.data,
                                    [field.key]: e.target.value,
                                  },
                                }
                              : prev,
                          )
                        }
                      />
                    </label>
                  );
                }
                return (
                  <label key={field.key}>
                    <span>{field.label}</span>
                    <input
                      type={
                        field.type === "number"
                          ? "number"
                          : field.type === "date"
                            ? "date"
                            : field.type === "url"
                              ? "url"
                              : "text"
                      }
                      required={field.required}
                      placeholder={field.placeholder}
                      value={typeof value === "string" ? value : ""}
                      onChange={(e) =>
                        setFormDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                data: {
                                  ...prev.data,
                                  [field.key]: e.target.value,
                                },
                              }
                            : prev,
                        )
                      }
                    />
                  </label>
                );
              })}

              <div className="record-field-pair">
                <label>
                  <span>Tags (comma-separated)</span>
                  <input
                    type="text"
                    placeholder="mcp, ux, onboarding"
                    value={formDraft.tagsText}
                    onChange={(e) =>
                      setFormDraft((prev) =>
                        prev ? { ...prev, tagsText: e.target.value } : prev,
                      )
                    }
                  />
                </label>
                <label>
                  <span>Source label</span>
                  <input
                    type="text"
                    placeholder="e.g. Customer call, Project X"
                    value={formDraft.sourceLabel}
                    onChange={(e) =>
                      setFormDraft((prev) =>
                        prev ? { ...prev, sourceLabel: e.target.value } : prev,
                      )
                    }
                  />
                </label>
              </div>
            </fieldset>

            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={formSaving}
                onClick={() => {
                  setFormDraft(null);
                  setFormError("");
                }}
              >
                Cancel
              </button>
              <button type="submit" className="primary" disabled={formSaving}>
                {formSaving
                  ? "Saving…"
                  : formDraft.editingId
                    ? "Save changes"
                    : `Create ${activeModule.singularName}`}
              </button>
              {formError && (
                <p role="alert" className="form-error">
                  {formError}
                </p>
              )}
            </div>
          </form>
        </Dialog>
      )}

      {/* Run Agent / Personal AI Handoff Dialog */}
      {agentTarget && (
        <Dialog
          ref={agentDialogRef}
          aria-labelledby="custom-mod-agent-dialog-title"
          aria-busy={triggeringAgent}
          onClose={() => {
            if (!triggeringAgent) {
              setAgentTarget(null);
              setAgentError("");
            }
          }}
        >
          <h2 id="custom-mod-agent-dialog-title">
            {agentTarget.action.label} · {agentTarget.record.key}
          </h2>
          {agentTarget.action.description && (
            <p className="view-description">{agentTarget.action.description}</p>
          )}
          <pre className="custom-mod-prompt-preview">{interpolatedPrompt}</pre>

          {actions && canTriggerAgents && agentProfiles.length > 0 && (
            <fieldset className="record-fields" disabled={triggeringAgent}>
              <label>
                <span>Run with Autonomous Agent</span>
                <select
                  value={selectedAgentId}
                  onChange={(e) => setSelectedAgentId(e.target.value)}
                >
                  {agentProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
          )}

          <AskAi
            compact
            title="Or send to your Personal AI Connection"
            label="Extra instructions (optional)"
            placeholder="Add any extra guidance before copying…"
            prompt={(extra) =>
              extra.trim()
                ? `${interpolatedPrompt}\n\nAdditional guidance: ${extra.trim()}`
                : interpolatedPrompt
            }
            copiedHint="Copied! Paste into Claude, Codex, Gemini, or your MCP-connected AI client."
          />

          <div className="dialog-actions">
            <button
              type="button"
              className="quiet"
              disabled={triggeringAgent}
              onClick={() => {
                setAgentTarget(null);
                setAgentError("");
              }}
            >
              Close
            </button>
            {actions && canTriggerAgents && agentProfiles.length > 0 && (
              <button
                type="button"
                className="primary"
                disabled={triggeringAgent || !selectedAgentId}
                onClick={() => void triggerAutonomousAgent()}
              >
                <Play size={13} weight="fill" aria-hidden="true" />
                {triggeringAgent ? "Starting…" : "Run Autonomous Agent"}
              </button>
            )}
            {agentError && (
              <p role="alert" className="form-error">
                {agentError}
              </p>
            )}
          </div>
        </Dialog>
      )}
    </section>
  );
}
