import { ArrowCounterClockwise } from "@phosphor-icons/react/ArrowCounterClockwise";
import { CalendarBlank } from "@phosphor-icons/react/CalendarBlank";
import { Check } from "@phosphor-icons/react/Check";
import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { Lightning } from "@phosphor-icons/react/Lightning";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Package } from "@phosphor-icons/react/Package";
import { Pause } from "@phosphor-icons/react/Pause";
import { PlayCircle } from "@phosphor-icons/react/PlayCircle";
import { Plus } from "@phosphor-icons/react/Plus";
import { Power } from "@phosphor-icons/react/Power";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import { X } from "@phosphor-icons/react/X";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  AutomationCatalog,
  AutomationPreview,
  AutomationRun,
  AutomationsState,
  ExternalAppCatalogState,
  ScheduledJob,
  ScheduledJobList,
  ScheduledJobRun,
  ScheduledJobRunList,
  isIntegrationPackV2,
  type AutomationCondition,
  type AutomationDraft,
  type AutomationFieldInfo,
  type AutomationInputMapping,
  type AutomationsConfiguration,
  type IntegrationStarterRecipe,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type ActionClient,
  type ModulePageProps,
  type RecordPageProps,
  type WebModule,
} from "@owneverything/core/web";
import { AskAi, Avatar, Combobox, type ComboboxOption } from "@owneverything/ui";
import { automationExamples, createAutomationPrompt } from "./ask-ai.ts";
import { manifest } from "./index.ts";
import {
  automationDraftFromStarterRecipe,
  checkAutomation,
  filterPublishedAutomations,
  starterRecipeDraftForEditor,
  type AutomationStatusFilter,
} from "./rules.ts";
import "./automations.css";

export { automationDraftFromStarterRecipe, starterRecipeDraftForEditor };

type State = z.infer<typeof AutomationsState>;
type Catalog = z.infer<typeof AutomationCatalog>;
type Run = z.infer<typeof AutomationRun>;
type Stat = State["stats"][number];
type Published = AutomationsConfiguration["automations"][number];
type Operator = AutomationCondition["operator"];
interface AvailableStarterRecipe {
  readonly appSlug: string;
  readonly appName: string;
  readonly recipe: IntegrationStarterRecipe;
}

type View = "automations" | "schedules" | "runs" | "history" | "recipes";
const statusOptions = [
  ["all", "All"],
  ["enabled", "Enabled"],
  ["disabled", "Disabled"],
] as const;

const titles: Record<View, string> = {
  automations: "Published automations",
  schedules: "Scheduled jobs",
  runs: "Run log",
  history: "Publication history",
  recipes: "Starter recipes",
};

interface ScheduleDraft {
  name: string;
  scheduleKind: "cron" | "once";
  cronExpression: string;
  timeZone: string;
  onceMode: "in" | "at";
  delaySeconds: string;
  runAt: string;
  mode: "agent" | "script";
  executionTarget: "cloud" | "paired_desktop";
  agentId: string;
  threadMode: "fresh" | "persistent";
  threadKey: string;
  prompt: string;
  scriptPath: string;
  commandId: string;
  workingDir: string;
  timeoutMs: string;
  enabled: boolean;
}

function blankSchedule(): ScheduleDraft {
  return {
    name: "",
    scheduleKind: "cron",
    cronExpression: "0 9 * * 1-5",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    onceMode: "in",
    delaySeconds: "300",
    runAt: "",
    mode: "agent",
    executionTarget: "cloud",
    agentId: "",
    threadMode: "fresh",
    threadKey: "",
    prompt: "",
    scriptPath: "",
    commandId: "",
    workingDir: "",
    timeoutMs: "60000",
    enabled: true,
  };
}
/** `automations.run.list` returns at most this many runs. */
const RUN_LIMIT = 50;
/** What the page says while its lists are being fetched. */
const LOADING = "Loading automations…";

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;
const isExternalIdentifier = (name: string) => name.startsWith("ext.");
/**
 * Picker options with each app's identifiers together, in the order the apps
 * first appear. Searching "integration" finds everything an integration adds.
 */
function pickerOptions<T>(
  items: readonly T[],
  option: (item: T) => ComboboxOption,
  current: string,
): ComboboxOption[] {
  const apps = new Map<string, ComboboxOption[]>();
  for (const item of items) {
    const entry = option(item);
    const [app = "", slug = ""] = entry.value.split(".");
    const key = app === "ext" ? `ext.${slug}` : app;
    apps.set(key, [
      ...(apps.get(key) ?? []),
      app === "ext" ? { ...entry, keywords: "integration" } : entry,
    ]);
  }
  const options = [...apps.values()].flat();
  // A published rule can name an event or action the installation no longer has.
  return current && !options.some((o) => o.value === current)
    ? [{ value: current, label: `${current} (not available)` }, ...options]
    : options;
}
const operators: { value: Operator; label: string }[] = [
  { value: "equals", label: "equals" },
  { value: "notEquals", label: "does not equal" },
  { value: "greaterThan", label: "is greater than" },
  { value: "lessThan", label: "is less than" },
  { value: "in", label: "is one of" },
];

/** Literal text typed by a person, read according to the field's declared JSON types. */
function coerce(text: string, types: readonly string[]): string | number | boolean | null {
  if (types.includes("boolean") && (text === "true" || text === "false"))
    return text === "true";
  if (
    (types.includes("number") || types.includes("integer")) &&
    text.trim() !== "" &&
    Number.isFinite(Number(text))
  )
    return Number(text);
  if (text === "" && types.includes("null")) return null;
  return text;
}
const show = (value: unknown) =>
  value === null || value === undefined ? "" : String(value);
/** A fixed value as it is stored, so `"5"`, `5` and `null` read differently. */
const literal = (value: unknown) => JSON.stringify(value);
const types = (fields: readonly AutomationFieldInfo[] | undefined, name: string) =>
  fields?.find((f) => f.name === name)?.types ?? [];

function blank(): AutomationDraft {
  return {
    id: crypto.randomUUID(),
    name: "",
    enabled: true,
    event: "",
    conditions: [],
    action: "",
    input: [],
  };
}
const draftOf = (content: AutomationsConfiguration): AutomationDraft[] =>
  content.automations.map(({ responsibleMemberId: _, ...draft }) => draft);
/** While something is in flight a control keeps its focus and does nothing. */
const idleOnly = (busy: boolean) => (run: () => void) => ({
  "aria-disabled": busy ? true : undefined,
  onClick: () => {
    if (!busy) run();
  },
});

/** The window event the host dispatches when a record changed elsewhere. */
const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
/** The agent-first way to make a rule: a prompt for the member's own AI client. */
function AskAiForAutomation({ catalog }: { catalog: Catalog }) {
  const examples = useMemo(() => automationExamples(catalog), [catalog]);
  return (
    <AskAi
      title="Ask your AI to build it"
      description="Say what should happen. Your AI chooses the event and the action and publishes the rule, which then appears here and runs with your permissions."
      label="What should it do?"
      placeholder="Describe it in your own words"
      examples={examples}
      prompt={createAutomationPrompt.render}
      copiedHint="Copied. Paste it into your AI client. The automation appears here once it is published."
    />
  );
}

function AutomationsPage({
  actions,
  Dialog = "dialog",
  confirm,
  navigation,
  viewState,
}: ModulePageProps) {
  const [state, setState] = useState<State | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [log, setLog] = useState<Run[]>([]);
  const [schedules, setSchedules] = useState<ScheduledJob[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<ScheduledJobRun[]>([]);
  const [starterRecipes, setStarterRecipes] = useState<AvailableStarterRecipe[]>([]);
  const [editing, setEditing] = useState<AutomationDraft | null>(null);
  const [creatingSchedule, setCreatingSchedule] = useState<ScheduleDraft | null>(null);
  /** The recipe's description, shown in the editor while its draft is open. */
  const [recipeNote, setRecipeNote] = useState("");
  /** A rule, run, or schedule open read-only in the dialog. */
  const [viewing, setViewing] = useState<
    { rule: Published } | { run: Run } | { schedule: ScheduledJob } | null
  >(null);
  const [preview, setPreview] = useState<z.infer<typeof AutomationPreview> | null>(null);
  const [error, setError] = useState("");
  /** What is in flight, as the footer says it; empty when idle. */
  const [busy, setBusy] = useState("");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<AutomationStatusFilter>("all");
  const search = useRef<HTMLInputElement>(null);
  const [revision, setRevision] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const canPublish = !!actions?.permissions.includes("configuration:publish");
  const canListExternalApps = !!actions?.permissions.includes("app:manage");

  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setBusy(LOADING);
    setError("");
    const externalAppsPromise = canListExternalApps
      ? actions.execute("workspace.externalApp.list", {}).catch(() => null)
      : Promise.resolve(null);
    Promise.all([
      actions.execute("automations.configuration.get", {}),
      actions.execute("automations.catalog", {}),
      actions.execute("automations.run.list", {}),
      actions.execute("automations.schedule.list", {}),
      actions.execute("automations.schedule.runs", {}),
      externalAppsPromise,
    ])
      .then(([s, c, r, sched, schedRuns, extApps]) => {
        if (cancelled) return;
        setState(AutomationsState.parse(s));
        setCatalog(AutomationCatalog.parse(c));
        setLog(z.array(AutomationRun).parse(r));
        setSchedules(ScheduledJobList.parse(sched).schedules);
        setScheduleRuns(ScheduledJobRunList.parse(schedRuns).runs);
        const parsedApps = extApps
          ? ExternalAppCatalogState.safeParse(extApps)
          : null;
        const recipes: AvailableStarterRecipe[] = [];
        if (parsedApps?.success) {
          for (const app of parsedApps.data.apps) {
            if (!app.enabled || !isIntegrationPackV2(app.manifest)) continue;
            for (const recipe of app.manifest.starterRecipes ?? []) {
              if (recipe.kind === "automation") {
                recipes.push({
                  appSlug: app.slug,
                  appName: app.name,
                  recipe,
                });
              }
            }
          }
        }
        setStarterRecipes(recipes);
      })
      .catch((cause) => !cancelled && setError(errorText(cause)))
      .finally(() => !cancelled && setBusy(""));
    return () => {
      cancelled = true;
    };
  }, [actions, canListExternalApps, revision]);

  // A rule published elsewhere, such as by the member's AI client, shows up
  // without a reload.
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === manifest.name) setRevision((v) => v + 1);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, []);

  if (!actions)
    return (
      <section className="module-page" aria-labelledby="automations-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="automations-title">Automations</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <Lightning size={20} aria-hidden="true" />
            <h2>Sign in to see automations</h2>
            <p>
              An automation runs one action when an event happens. This preview
              contains no saved rules.
            </p>
          </div>
        </div>
      </section>
    );

  async function perform(operation: () => Promise<void>, status = "Publishing…") {
    setBusy(status);
    setError("");
    try {
      await operation();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy("");
    }
  }
  const whenIdle = idleOnly(!!busy);
  /** One retry key per distinct request, so a repeated click reuses the receipt. */
  async function mutate(client: ActionClient, action: string, input: unknown) {
    const fingerprint = JSON.stringify({ action, input });
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    await client.execute(action, input, pending.current.key);
    pending.current = null;
    setRevision((v) => v + 1);
  }
  const withEdit = (draft: AutomationDraft): AutomationDraft[] => {
    const all = state ? draftOf(state.content) : [];
    return all.some((a) => a.id === draft.id)
      ? all.map((a) => (a.id === draft.id ? draft : a))
      : [...all, draft];
  };
  function publish(automations: AutomationDraft[]) {
    if (!actions || !state) return Promise.resolve();
    return mutate(actions, "automations.configuration.publish", {
      content: { automations },
      expectedRevision: state.current?.revision ?? null,
    });
  }
  function edit(draft: AutomationDraft, note = "") {
    setEditing(draft);
    setRecipeNote(note);
    setPreview(null);
    setError("");
    dialog.current?.showModal();
  }
  function inspect(target: NonNullable<typeof viewing>) {
    setViewing(target);
    dialog.current?.showModal();
  }
  /** Checks a draft with every published rule, as publishing would. */
  function validate(draft: AutomationDraft) {
    if (!actions) return;
    void perform(async () => {
      setPreview(
        AutomationPreview.parse(
          await actions.execute("automations.configuration.preview", {
            automations: withEdit(draft),
          }),
        ),
      );
    }, "Checking…");
  }

  const memberName = (id: string) => state?.members.find((m) => m.id === id)?.name;
  const stat = (automationId: string) =>
    state?.stats.find(
      (s) => s.automationId === automationId && s.revisionId === state.current?.id,
    );
  const published = (automationId: string) =>
    state?.content.automations.find((a) => a.id === automationId);
  const nameOf = (automationId: string) =>
    published(automationId)?.name ?? "Removed automation";

  const requested = viewState?.value["view"];
  const view: View =
    requested === "schedules" || requested === "runs" || requested === "history"
      ? requested
      : // A link to the recipes holds while they load; without any it opens the list.
        requested === "recipes" && (!state || starterRecipes.length > 0)
        ? "recipes"
        : "automations";
  const current = state?.current;
  /** The server returns the newest revisions only; their numbers give the total. */
  const earlierRevisions = !!current && state.history.length < current.revision;
  // A list cut off at its limit says so, as "50+".
  const count = {
    automations: state?.content.automations.length,
    schedules: schedules.length,
    runs: log.length < RUN_LIMIT ? log.length : `${RUN_LIMIT}+`,
    history: earlierRevisions ? `${state.history.length}+` : state?.history.length,
    recipes: starterRecipes.length,
  }[view];
  const navItem = (key: View, Icon: typeof Lightning, total?: number) => (
    <button
      type="button"
      className="side-nav-item"
      aria-current={view === key ? "page" : undefined}
      onClick={() => {
        viewState?.replace(key === "automations" ? {} : { view: key });
        navigation?.close();
      }}
    >
      <Icon size={16} aria-hidden="true" />
      <span>{titles[key]}</span>
      {total !== undefined && <span className="side-nav-count">{total}</span>}
    </button>
  );
  const nav = (
    <nav className="side-nav-group" aria-label="Automations views">
      <p className="side-nav-label">Views</p>
      {navItem("automations", Lightning, state?.content.automations.length)}
      {navItem("schedules", CalendarBlank, schedules.length)}
      {navItem("runs", ListChecks)}
      {navItem("history", ClockCounterClockwise)}
      {starterRecipes.length > 0 &&
        navItem("recipes", Package, starterRecipes.length)}
    </nav>
  );

  const { visible, counts } = filterPublishedAutomations(
    state?.content.automations ?? [],
    query,
    statusFilter,
  );

  const automationsView = (loaded: State) =>
    loaded.content.automations.length && !visible.length ? (
      <div className="empty-state">
        <MagnifyingGlass size={20} aria-hidden="true" />
        <h2>No matching automations</h2>
        <p>Try a different search or choose another status.</p>
        <button
          type="button"
          className="quiet"
          onClick={() => {
            setQuery("");
            setStatusFilter("all");
            search.current?.focus();
          }}
        >
          Clear filters
        </button>
      </div>
    ) : loaded.content.automations.length ? (
      <table className="list-table">
        <thead>
          <tr>
            <th>Automation</th>
            <th className="automations-fill col-secondary">When → then</th>
            <th className="col-optional">Responsible</th>
            <th className="col-optional">Runs this revision</th>
            <th>Status</th>
            {canPublish && (
              <th className="actions-col">
                <span className="sr-only">Enable or disable</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {visible.map((a) => {
            const s = stat(a.id);
            return (
              <tr key={a.id}>
                <td className="automations-name">
                  <button
                    type="button"
                    className="record-link"
                    onClick={() => {
                      if (!canPublish) return inspect({ rule: a });
                      const { responsibleMemberId: _, ...draft } = a;
                      edit(draft);
                    }}
                  >
                    <span>{a.name}</span>
                  </button>
                </td>
                <td className="automations-fill col-secondary">
                  <div>
                    <span className="automations-rule">
                      <code>{a.event}</code> → <code>{a.action}</code>
                    </span>
                    {a.conditions.length > 0 && (
                      <small>{plural(a.conditions.length, "condition")}</small>
                    )}
                  </div>
                </td>
                <td className="col-optional">
                  <Member
                    name={memberName(a.responsibleMemberId)}
                    former={<span className="badge warn">Former member</span>}
                  />
                </td>
                <td className="automations-runs col-optional">
                  <span>{s?.runs ?? 0}</span>{" "}
                  {!!s?.failures && (
                    <span className="badge danger">{s.failures} failed</span>
                  )}
                </td>
                <td>
                  <span className={a.enabled ? "badge success" : "badge"}>
                    {a.enabled ? "Enabled" : "Disabled"}
                  </span>
                </td>
                {canPublish && (
                  <td className="actions-col">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`${a.enabled ? "Disable" : "Enable"} ${a.name}`}
                      title={a.enabled ? "Disable" : "Enable"}
                      {...whenIdle(() =>
                        void perform(() =>
                          publish(
                            draftOf(loaded.content).map((d) =>
                              d.id === a.id ? { ...d, enabled: !d.enabled } : d,
                            ),
                          ),
                        ),
                      )}
                    >
                      <Power size={16} aria-hidden="true" />
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    ) : canPublish && catalog ? (
      <>
        <div className="empty-state">
          <Lightning size={20} aria-hidden="true" />
          <h2>No automations yet</h2>
          <p>
            An automation runs one action when an event happens. Describe the
            first one to your AI, or use New automation to set it up by hand.
          </p>
        </div>
        <AskAiForAutomation catalog={catalog} />
      </>
    ) : (
      <div className="empty-state">
        <Lightning size={20} aria-hidden="true" />
        <h2>No automations yet</h2>
        <p>
          An automation runs one action when an event happens.{" "}
          {canPublish
            ? "Use New automation to publish the first one."
            : "Members who can publish configuration can add one."}
        </p>
      </div>
    );

  const schedulesView = () => (
    <>
      {schedules.length ? (
        <table className="list-table">
          <thead>
            <tr>
              <th>Job</th>
              <th className="col-secondary">Schedule</th>
              <th className="col-optional">Mode &amp; target</th>
              <th className="col-optional">Next run</th>
              <th>Status</th>
              {canPublish && (
                <th className="actions-col">
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {schedules.map((job) => (
              <tr key={job.id}>
                <td className="automations-name">
                  <button
                    type="button"
                    className="record-link"
                    onClick={() => inspect({ schedule: job })}
                  >
                    <span>{job.name}</span>
                  </button>
                </td>
                <td className="col-secondary">
                  {job.scheduleKind === "cron" ? (
                    <>
                      <code>{job.cronExpression}</code>{" "}
                      <small className="muted">{job.timeZone}</small>
                    </>
                  ) : (
                    <>
                      Once{" "}
                      {job.runAt ? (
                        <time dateTime={job.runAt}>{formatDateTime(job.runAt)}</time>
                      ) : (
                        "—"
                      )}
                    </>
                  )}
                </td>
                <td className="col-optional">
                  <code>{job.mode}</code> · <code>{job.executionTarget}</code>
                </td>
                <td className="col-optional">
                  {job.nextRunAt ? (
                    <time dateTime={job.nextRunAt}>{formatDateTime(job.nextRunAt)}</time>
                  ) : (
                    "—"
                  )}
                </td>
                <td>
                  <span
                    className={
                      job.pausedAt
                        ? "badge warn"
                        : job.enabled
                          ? "badge success"
                          : "badge"
                    }
                  >
                    {job.pausedAt ? "Paused" : job.enabled ? "Enabled" : "Disabled"}
                  </span>{" "}
                  {job.lastOutcome && (
                    <span
                      className={
                        job.lastOutcome === "failed"
                          ? "badge danger"
                          : job.lastOutcome === "succeeded"
                            ? "badge success"
                            : "badge"
                      }
                    >
                      {job.lastOutcome}
                    </span>
                  )}
                </td>
                {canPublish && (
                  <td className="actions-col">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Run ${job.name} now`}
                      title="Run now"
                      {...whenIdle(() =>
                        void perform(
                          () => mutate(actions, "automations.schedule.trigger", { id: job.id }),
                          "Triggering…",
                        ),
                      )}
                    >
                      <PlayCircle size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`${job.pausedAt ? "Resume" : "Pause"} ${job.name}`}
                      title={job.pausedAt ? "Resume" : "Pause"}
                      {...whenIdle(() =>
                        void perform(
                          () =>
                            mutate(
                              actions,
                              job.pausedAt
                                ? "automations.schedule.resume"
                                : "automations.schedule.pause",
                              { id: job.id, expectedVersion: job.version },
                            ),
                          job.pausedAt ? "Resuming…" : "Pausing…",
                        ),
                      )}
                    >
                      {job.pausedAt ? (
                        <Power size={16} aria-hidden="true" />
                      ) : (
                        <Pause size={16} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Delete ${job.name}`}
                      title="Delete"
                      {...whenIdle(async () => {
                        if (
                          !(await confirm?.({
                            title: `Delete "${job.name}"?`,
                            message: "This removes the scheduled job and cancels queued runs.",
                            confirmLabel: "Delete",
                            tone: "danger",
                          }))
                        )
                          return;
                        void perform(
                          () =>
                            mutate(actions, "automations.schedule.delete", {
                              id: job.id,
                              expectedVersion: job.version,
                            }),
                          "Deleting…",
                        );
                      })}
                    >
                      <Trash size={16} aria-hidden="true" />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="empty-state">
          <CalendarBlank size={20} aria-hidden="true" />
          <h2>No scheduled jobs yet</h2>
          <p>
            Schedule recurring cron jobs (with IANA timezones) or one-shot runs in
            agent or script mode.
          </p>
        </div>
      )}
      {scheduleRuns.length > 0 && (
        <div style={{ marginTop: 24 }}>
          <h2 style={{ fontSize: "var(--text-base)", marginBottom: 8 }}>
            Recent scheduled runs
          </h2>
          <table className="list-table">
            <thead>
              <tr>
                <th>Scheduled for</th>
                <th>Status</th>
                <th className="col-secondary">Job</th>
                <th className="col-optional">Trigger</th>
                <th className="automations-fill col-optional">Summary / Error</th>
              </tr>
            </thead>
            <tbody>
              {scheduleRuns.map((sr) => {
                const jobName =
                  schedules.find((s) => s.id === sr.scheduleId)?.name ?? sr.scheduleId;
                return (
                  <tr key={sr.id}>
                    <td>
                      <time dateTime={sr.scheduledFor}>
                        {formatDateTime(sr.scheduledFor)}
                      </time>
                    </td>
                    <td>
                      <span
                        className={
                          sr.status === "succeeded"
                            ? "badge success"
                            : sr.status === "failed"
                              ? "badge danger"
                              : sr.status === "paused_approval" ||
                                  sr.status === "skipped_offline"
                                ? "badge warn"
                                : "badge"
                        }
                      >
                        {sr.status}
                      </span>
                    </td>
                    <td className="col-secondary">{jobName}</td>
                    <td className="col-optional">
                      <code>{sr.triggerKind}</code> · <code>{sr.executionTarget}</code>
                    </td>
                    <td className="automations-fill col-optional muted">
                      {sr.error ?? sr.stdoutSummary ?? "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );

  const runsView = () =>
    log.length ? (
      <table className="list-table">
        <thead>
          <tr>
            <th>When</th>
            <th>Outcome</th>
            <th className="col-secondary">Automation</th>
            <th className="col-optional">Event</th>
            <th className="automations-fill col-optional">Error</th>
          </tr>
        </thead>
        <tbody>
          {log.map((run) => (
            <tr key={run.id}>
              <td className="automations-run-when">
                <button
                  type="button"
                  className="record-link"
                  aria-label={`Run of ${nameOf(run.automationId)}, ${formatDateTime(run.updatedAt)}`}
                  onClick={() => inspect({ run })}
                >
                  <time dateTime={run.updatedAt}>{formatDateTime(run.updatedAt)}</time>
                </button>
                <div className="automations-run-name">{nameOf(run.automationId)}</div>
              </td>
              <td>
                <Outcome run={run} />
              </td>
              <td className="col-secondary">{nameOf(run.automationId)}</td>
              <td className="col-optional">
                <code>{run.eventType}</code>
              </td>
              <td className="automations-fill col-optional muted">{run.error}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div className="empty-state">
        <ListChecks size={20} aria-hidden="true" />
        <h2>No runs yet</h2>
        <p>
          A run is recorded each time an enabled automation's event happens and
          its conditions match.
        </p>
      </div>
    );

  const historyView = (loaded: State) =>
    loaded.history.length ? (
      <table className="list-table">
        <thead>
          <tr>
            <th>Revision</th>
            <th className="col-secondary">Published by</th>
            <th>Published</th>
            {canPublish && (
              <th className="actions-col">
                <span className="sr-only">Revert</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {loaded.history.map((r) => (
            <tr key={r.id}>
              <td>
                <span>Revision {r.revision}</span>{" "}
                {r.id === loaded.current?.id && (
                  <span className="badge accent">Current</span>
                )}
              </td>
              <td className="col-secondary">
                {r.actor.kind === "user" ? (
                  <Member name={memberName(r.actor.id)} />
                ) : (
                  "The system"
                )}
              </td>
              <td>
                <time dateTime={r.createdAt}>{formatDateTime(r.createdAt)}</time>
              </td>
              {canPublish && (
                <td className="actions-col">
                  {r.id !== loaded.current?.id && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Revert to revision ${r.revision}`}
                      title={`Revert to revision ${r.revision}`}
                      {...whenIdle(async () => {
                        if (
                          !(await confirm?.({
                            title: `Revert to revision ${r.revision}?`,
                            message:
                              "This publishes the earlier rules as a new revision. Changed rules become your responsibility.",
                            confirmLabel: "Revert",
                          }))
                        )
                          return;
                        void perform(() =>
                          mutate(actions, "automations.configuration.revert", {
                            revisionId: r.id,
                            expectedRevision: loaded.current?.revision ?? null,
                          }),
                        );
                      })}
                    >
                      <ArrowCounterClockwise size={16} aria-hidden="true" />
                    </button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <div className="empty-state">
        <ClockCounterClockwise size={20} aria-hidden="true" />
        <h2>No revisions yet</h2>
        <p>Each time automations are published, the revision is listed here.</p>
      </div>
    );

  const recipesView = (loaded: State) => (
    <table className="list-table">
      <thead>
        <tr>
          <th>Recipe</th>
          <th className="col-secondary">Integration</th>
          <th className="col-optional">When → then</th>
          <th className="automations-fill col-secondary">Description</th>
          {canPublish && (
            <th className="actions-col">
              <span className="sr-only">Add</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {starterRecipes.map(({ appSlug, appName, recipe }) => {
          const draftPreview = starterRecipeDraftForEditor(recipe);
          let ready = false;
          if (catalog) {
            try {
              ready =
                checkAutomation(automationDraftFromStarterRecipe(recipe), catalog)
                  .issues.length === 0;
            } catch {
              ready = false;
            }
          }
          return (
            <tr key={`${appSlug}:${recipe.id}`}>
              <td className="automations-name">
                {canPublish ? (
                  <button
                    type="button"
                    className="record-link"
                    onClick={() => edit(draftPreview, recipe.description)}
                  >
                    <span>{recipe.name}</span>
                  </button>
                ) : (
                  recipe.name
                )}
              </td>
              <td className="col-secondary">
                <span className="label-chip label-blue">{appName}</span>
              </td>
              <td className="automations-rule col-optional">
                {draftPreview.event ? <code>{draftPreview.event}</code> : "Choose event"}{" "}
                →{" "}
                {draftPreview.action ? (
                  <code>{draftPreview.action}</code>
                ) : (
                  "Choose action"
                )}
              </td>
              <td className="automations-fill col-secondary muted">{recipe.description}</td>
              {canPublish && (
                <td className="actions-col">
                  {ready && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Add ${recipe.name} as a disabled automation`}
                      title="Add as disabled"
                      {...whenIdle(() =>
                        void perform(async () => {
                          await publish([
                            ...draftOf(loaded.content),
                            automationDraftFromStarterRecipe(recipe),
                          ]);
                          // Show the new rule where it now lives.
                          viewState?.replace({});
                        }),
                      )}
                    >
                      <Plus size={16} aria-hidden="true" />
                    </button>
                  )}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  /** The published rule behind the draft in the editor; none for a new one. */
  const editingRule = editing && published(editing.id);
  return (
    <section className="module-page automations-page" aria-labelledby="automations-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="automations-title">{titles[view]}</h1>
          {state && <span className="count">{count}</span>}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-busy={busy === LOADING}
            {...whenIdle(() => setRevision((v) => v + 1))}
          >
            Refresh
          </button>
          {canPublish && view === "automations" && (
            <button
              type="button"
              className="primary"
              disabled={!state || !catalog}
              {...whenIdle(() => edit(blank()))}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New automation
            </button>
          )}
          {canPublish && view === "schedules" && (
            <button
              type="button"
              className="primary"
              disabled={!state}
              {...whenIdle(() => {
                setCreatingSchedule(blankSchedule());
                setError("");
                dialog.current?.showModal();
              })}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New scheduled job
            </button>
          )}
        </div>
      </header>
      {view === "automations" && (
        <p className="view-description">
          Automations react to events only and run with the responsible
          member's permissions.
        </p>
      )}
      {view === "automations" && state && state.content.automations.length > 0 && (
        <div className="view-toolbar automations-filters">
          <label className="search">
            <MagnifyingGlass size={15} aria-hidden="true" />
            <input
              ref={search}
              type="search"
              aria-label="Search automations"
              placeholder="Name, event or action…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="segmented" role="group" aria-label="Filter automations by status">
            {statusOptions.map(([status, label]) => (
              <button
                key={status}
                type="button"
                aria-pressed={statusFilter === status}
                onClick={() => setStatusFilter(status)}
              >
                {label} ({counts[status]})
              </button>
            ))}
          </div>
          <span className="sr-only" role="status">
            {plural(visible.length, "matching automation")}
          </span>
        </div>
      )}
      {view === "schedules" && (
        <p className="view-description">
          Timezone-aware cron and one-shot schedules running agents or gatekeeper
          scripts on cloud or paired desktop targets.
        </p>
      )}
      {view === "recipes" && (
        <p className="view-description">
          Templates from enabled integrations. A recipe is added disabled so you
          can review it before you enable it.
        </p>
      )}
      {error && !editing && !creatingSchedule && (
        <p className="notice danger" role="alert">
          <Warning size={16} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
      <div className="view-body">
        {!state
          ? busy && (
              <p role="status" className="module-status">
                {LOADING}
              </p>
            )
          : view === "schedules"
            ? schedulesView()
            : view === "runs"
              ? runsView()
              : view === "history"
                ? historyView(state)
                : view === "recipes"
                  ? recipesView(state)
                  : automationsView(state)}
      </div>
      {state && (
        <div className="view-footer">
          <span role="status">
            {busy ? (
              busy
            ) : view === "runs" && log.length >= RUN_LIMIT ? (
              `Showing the ${RUN_LIMIT} most recent runs`
            ) : view === "history" && earlierRevisions ? (
              `Showing the ${state.history.length} most recent of ${current.revision} revisions`
            ) : current ? (
              <>
                Revision {current.revision} · published{" "}
                <time dateTime={current.createdAt}>
                  {formatDateTime(current.createdAt)}
                </time>
              </>
            ) : (
              "Nothing is published yet"
            )}
          </span>
        </div>
      )}

      <Dialog
        ref={dialog}
        className="record-dialog"
        aria-labelledby="automations-dialog-title"
        aria-busy={!!busy}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        onClose={() => {
          setEditing(null);
          setCreatingSchedule(null);
          setViewing(null);
          setError("");
        }}
      >
        {viewing && "rule" in viewing && (
          <RuleDetails
            rule={viewing.rule}
            responsible={memberName(viewing.rule.responsibleMemberId)}
            stat={stat(viewing.rule.id)}
          />
        )}
        {viewing && "run" in viewing && (
          <RunDetails
            run={viewing.run}
            automation={nameOf(viewing.run.automationId)}
            responsible={memberName(viewing.run.responsibleMemberId)}
          />
        )}
        {viewing && "schedule" in viewing && (
          <ScheduleDetails
            job={viewing.schedule}
            responsible={memberName(viewing.schedule.responsibleMemberId)}
          />
        )}
        {creatingSchedule && (
          <ScheduleCreateForm
            draft={creatingSchedule}
            busy={!!busy}
            error={error}
            onChange={setCreatingSchedule}
            onSubmit={() => {
              const d = creatingSchedule;
              const timeoutMs = Number.parseInt(d.timeoutMs, 10);
              const payload: Record<string, unknown> = {
                name: d.name,
                enabled: d.enabled,
                scheduleKind: d.scheduleKind,
                timeZone: d.timeZone,
                mode: d.mode,
                executionTarget: d.executionTarget,
                threadMode: d.threadMode,
                prompt: d.prompt,
                ...(d.threadKey.trim() ? { threadKey: d.threadKey.trim() } : {}),
                ...(d.agentId.trim() ? { agentId: d.agentId.trim() } : {}),
              };
              if (d.scheduleKind === "cron") {
                payload["cronExpression"] = d.cronExpression;
              } else if (d.onceMode === "in") {
                payload["delaySeconds"] = Number.parseInt(d.delaySeconds, 10);
              } else {
                payload["runAt"] = new Date(d.runAt).toISOString();
              }
              if (d.mode === "script") {
                payload["scriptConfig"] = {
                  ...(d.commandId.trim() ? { commandId: d.commandId.trim() } : {}),
                  ...(d.scriptPath.trim() ? { scriptPath: d.scriptPath.trim() } : {}),
                  ...(d.workingDir.trim() ? { workingDir: d.workingDir.trim() } : {}),
                  timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60_000,
                };
              }
              void perform(async () => {
                await mutate(actions, "automations.schedule.create", payload);
                dialog.current?.close();
              }, "Creating…");
            }}
            onClose={() => dialog.current?.close()}
          />
        )}
        {editing && catalog && (
          <AutomationForm
            draft={editing}
            note={recipeNote}
            askAi={
              // A blank new rule: not a published one or a recipe.
              !editingRule && !recipeNote ? (
                <AskAiForAutomation catalog={catalog} />
              ) : null
            }
            catalog={catalog}
            preview={preview}
            stat={stat(editing.id)}
            orphaned={
              !!editingRule && !memberName(editingRule.responsibleMemberId)
            }
            busy={!!busy}
            error={error}
            onChange={(next) => {
              // An edit made during a check is dropped, so the result matches the draft.
              if (busy) return;
              setEditing(next);
              setPreview(null);
            }}
            onPreview={() => validate(editing)}
            onPublish={() =>
              void perform(async () => {
                await publish(withEdit(editing));
                dialog.current?.close();
              })
            }
            onRemove={
              state && editingRule
                ? async () => {
                    if (
                      !(await confirm?.({
                        title: "Remove this automation?",
                        message:
                          "This publishes a new revision without it. You can revert to an earlier revision from Publication history.",
                        confirmLabel: "Remove and publish",
                        tone: "danger",
                      }))
                    )
                      return;
                    void perform(async () => {
                      await publish(
                        draftOf(state.content).filter((a) => a.id !== editing.id),
                      );
                      dialog.current?.close();
                    });
                  }
                : undefined
            }
            onClose={() => dialog.current?.close()}
          />
        )}
      </Dialog>
    </section>
  );
}

/** A member with their avatar; a name that no longer resolves is a former member. */
function Member({
  name,
  former = "Former member",
}: {
  name: string | undefined;
  former?: ReactNode;
}) {
  if (!name) return former;
  return (
    <span className="automations-member">
      <Avatar name={name} size={18} />
      <span>{name}</span>
    </span>
  );
}

function Outcome({ run }: { run: Run }) {
  return (
    <>
      <span className={run.outcome === "succeeded" ? "badge success" : "badge danger"}>
        {run.outcome === "succeeded" ? "Succeeded" : "Failed"}
      </span>{" "}
      {run.attempts > 1 && <small>{run.attempts} attempts</small>}
    </>
  );
}

/** What a member should know about a published rule before reading or changing it. */
function RuleWarnings({ stat, orphaned }: { stat: Stat | undefined; orphaned: boolean }) {
  return (
    <>
      {orphaned && (
        <div className="notice warn" role="status">
          <Warning size={16} aria-hidden="true" />
          <span>
            The responsible member has left the workspace. Runs fail until a
            member with access publishes this automation again.
          </span>
        </div>
      )}
      {!!stat?.failures && (
        <div className="notice warn" role="status">
          <Warning size={16} aria-hidden="true" />
          <span>
            {stat.failures} of {plural(stat.runs, "run")} failed in this revision.
            {stat.lastError && ` Last error: ${stat.lastError}`}
          </span>
        </div>
      )}
    </>
  );
}

/** A published rule, read-only: in the dialog for members who cannot publish, and as a record. */
function RuleDetails({
  rule,
  responsible,
  stat,
  Title = "h2",
}: {
  rule: Published;
  responsible: string | undefined;
  stat: Stat | undefined;
  /** The dialog's title is its `h2`; a record panel already has a title above. */
  Title?: "h1" | "h2" | "h3";
}) {
  return (
    <>
      <Title id={Title === "h2" ? "automations-dialog-title" : undefined}>
        {rule.name}
      </Title>
      <RuleWarnings stat={stat} orphaned={!responsible} />
      <dl className="record-properties">
        <dt>Status</dt>
        <dd>
          <span className={rule.enabled ? "badge success" : "badge"}>
            {rule.enabled ? "Enabled" : "Disabled"}
          </span>
        </dd>
        <dt>When</dt>
        <dd>
          <code>{rule.event}</code>
        </dd>
        <dt>Only if</dt>
        <dd>
          {rule.conditions.length
            ? rule.conditions.map((c, index) => (
                <div key={index}>
                  <code>{c.field}</code>{" "}
                  {operators.find((o) => o.value === c.operator)?.label}{" "}
                  <code>
                    {c.operator === "in" ? c.values.map(literal).join(", ") : literal(c.value)}
                  </code>
                </div>
              ))
            : "No conditions"}
        </dd>
        <dt>Then</dt>
        <dd>
          <code>{rule.action}</code>
        </dd>
        <dt>Input</dt>
        <dd>
          {rule.input.length
            ? rule.input.map((m, index) => (
                <div key={index}>
                  <code>{m.property}</code>{" "}
                  {"field" in m ? "from event field" : "set to"}{" "}
                  <code>{"field" in m ? m.field : literal(m.value)}</code>
                </div>
              ))
            : "No input"}
        </dd>
        <dt>Runs as</dt>
        <dd>
          <Member name={responsible} />
        </dd>
        <dt>Runs</dt>
        <dd>
          {stat?.runs ?? 0} in this revision
          {stat?.lastRunAt && (
            <>
              , last{" "}
              <time dateTime={stat.lastRunAt}>{formatDateTime(stat.lastRunAt)}</time>
            </>
          )}
        </dd>
      </dl>
    </>
  );
}

/** One run in full: the list shows its error on a single line. */
function RunDetails({
  run,
  automation,
  responsible,
}: {
  run: Run;
  automation: string;
  responsible: string | undefined;
}) {
  return (
    <>
      <h2 id="automations-dialog-title">Run of {automation}</h2>
      {run.error && (
        <div className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{run.error}</span>
        </div>
      )}
      <dl className="record-properties">
        <dt>Outcome</dt>
        <dd>
          <Outcome run={run} />
        </dd>
        <dt>When</dt>
        <dd>
          <time dateTime={run.updatedAt}>{formatDateTime(run.updatedAt)}</time>
        </dd>
        <dt>Event</dt>
        <dd>
          <code>{run.eventType}</code>
        </dd>
        <dt>Action</dt>
        <dd>
          <code>{run.action}</code>
        </dd>
        <dt>Ran as</dt>
        <dd>
          <Member name={responsible} />
        </dd>
      </dl>
    </>
  );
}

function AutomationForm({
  draft,
  note,
  askAi,
  catalog,
  preview,
  stat,
  orphaned,
  busy,
  error,
  onChange,
  onPreview,
  onPublish,
  onRemove,
  onClose,
}: {
  draft: AutomationDraft;
  /** The description of the starter recipe the draft came from, if any. */
  note: string;
  /** The agent-first way to make this rule, offered above the fields of a blank one. */
  askAi: ReactNode;
  catalog: Catalog;
  preview: z.infer<typeof AutomationPreview> | null;
  /** Runs of the published automation in the current revision, if any. */
  stat: Stat | undefined;
  /** The published automation's responsible member has left the workspace. */
  orphaned: boolean;
  busy: boolean;
  error: string;
  onChange(next: AutomationDraft): void;
  onPreview(): void;
  onPublish(): void;
  onRemove: (() => void) | undefined;
  onClose(): void;
}) {
  const event = catalog.events.find((e) => e.type === draft.event);
  const action = catalog.actions.find((a) => a.name === draft.action);
  const eventOptions = useMemo(
    () => pickerOptions(catalog.events, (e) => ({ value: e.type, label: e.type }), draft.event),
    [catalog, draft.event],
  );
  const actionOptions = useMemo(
    () =>
      pickerOptions(
        catalog.actions,
        (a) => ({
          value: a.name,
          label: a.mutation ? a.name : `${a.name} (read only)`,
          description: a.description,
        }),
        draft.action,
      ),
    [catalog, draft.action],
  );
  const whenIdle = idleOnly(busy);
  const report = preview?.automations.find((a) => a.id === draft.id);
  /** The pickers have no native "required", so Validate waits for both choices. */
  const ready = !!draft.event && !!draft.action;
  // The server validates every automation together, so another one can block this publish.
  const blockers =
    preview?.automations.filter((a) => a.id !== draft.id && a.issues.length) ?? [];
  // The result lands below the fields; bring it into view above the action bar.
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || report) result.current?.scrollIntoView({ block: "nearest" });
  }, [error, report]);
  const setCondition = (index: number, next: AutomationCondition) =>
    onChange({
      ...draft,
      conditions: draft.conditions.map((c, i) => (i === index ? next : c)),
    });
  const setInput = (index: number, next: AutomationInputMapping) =>
    onChange({ ...draft, input: draft.input.map((m, i) => (i === index ? next : m)) });
  const check = (key: string, ok: boolean, text: ReactNode) => (
    <li key={key} className={ok ? undefined : "automations-unresolved"}>
      {ok ? <Check size={14} aria-hidden="true" /> : <X size={14} aria-hidden="true" />}
      <span>{text}</span>
    </li>
  );
  return (
    <form
      className="record-edit-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onPreview();
      }}
    >
      <h2 id="automations-dialog-title">
        {onRemove ? "Edit automation" : "New automation"}
      </h2>
      {note && <p>{note}</p>}
      <p>
        One event, optional conditions that must all match, and one action.
        Changes apply to events that happen after you publish.
      </p>
      <RuleWarnings stat={stat} orphaned={orphaned} />
      {askAi}
      {askAi && <p className="automations-by-hand">Or set it up by hand</p>}
      <fieldset className="record-fields">
        <label>
          Name
          <input
            required
            maxLength={120}
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          When this event happens
          <Combobox
            ariaLabel="When this event happens"
            placeholder="Choose an event"
            searchPlaceholder="Search events…"
            emptyText="No events match."
            options={eventOptions}
            value={draft.event || null}
            onChange={(next) => {
              if (typeof next === "string")
                onChange({ ...draft, event: next, conditions: [] });
            }}
          />
        </label>
        <fieldset>
          <legend>Only if all of these match</legend>
          {!event?.fields.length && (
            <p className="automations-hint">
              {event
                ? "This event has no fields to compare."
                : "Choose an event to compare its fields."}
            </p>
          )}
          {draft.conditions.map((condition, index) => (
            <div className="automations-row" key={index}>
              <select
                aria-label={`Condition ${index + 1} field`}
                value={condition.field}
                onChange={(e) => setCondition(index, { ...condition, field: e.target.value })}
              >
                {event?.fields.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </select>
              <select
                aria-label={`Condition ${index + 1} comparison`}
                value={condition.operator}
                onChange={(e) => {
                  const operator = e.target.value as Operator;
                  const field = condition.field;
                  setCondition(
                    index,
                    operator === "in"
                      ? { field, operator, values: [""] }
                      : operator === "greaterThan" || operator === "lessThan"
                        ? { field, operator, value: 0 }
                        : { field, operator, value: "" },
                  );
                }}
              >
                {operators.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Condition ${index + 1} value`}
                placeholder={condition.operator === "in" ? "Comma-separated values" : "Value"}
                value={
                  condition.operator === "in"
                    ? condition.values.join(", ")
                    : show(condition.value)
                }
                onChange={(e) => {
                  const fieldTypes = types(event?.fields, condition.field);
                  if (condition.operator === "in")
                    setCondition(index, {
                      ...condition,
                      values: e.target.value.split(",").map((v) => {
                        const value = coerce(v.trim(), fieldTypes);
                        return typeof value === "number" ? value : String(value ?? "");
                      }),
                    });
                  else if (
                    condition.operator === "greaterThan" ||
                    condition.operator === "lessThan"
                  )
                    setCondition(index, { ...condition, value: Number(e.target.value) });
                  else
                    setCondition(index, {
                      field: condition.field,
                      operator: condition.operator as "equals" | "notEquals",
                      value: coerce(e.target.value, fieldTypes),
                    });
                }}
              />
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove condition ${index + 1}`}
                title="Remove condition"
                onClick={() =>
                  onChange({
                    ...draft,
                    conditions: draft.conditions.filter((_, i) => i !== index),
                  })
                }
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="quiet"
            disabled={!event?.fields.length || draft.conditions.length >= 10}
            onClick={() =>
              onChange({
                ...draft,
                conditions: [
                  ...draft.conditions,
                  { field: event!.fields[0]!.name, operator: "equals", value: "" },
                ],
              })
            }
          >
            <Plus size={14} aria-hidden="true" />
            Add condition
          </button>
        </fieldset>
        <label>
          Then run this action
          <Combobox
            ariaLabel="Then run this action"
            placeholder="Choose an action"
            searchPlaceholder="Search actions…"
            emptyText="No actions match."
            options={actionOptions}
            value={draft.action || null}
            onChange={(name) => {
              if (typeof name !== "string") return;
              const next = catalog.actions.find((a) => a.name === name);
              onChange({
                ...draft,
                action: name,
                // Start with every required input so the mapping is complete.
                input: (next?.properties ?? [])
                  .filter((p) => p.required)
                  .map((p) => ({ property: p.name, value: "" })),
              });
            }}
          />
        </label>
        <fieldset>
          <legend>Action input</legend>
          <p className="automations-hint">
            {action
              ? `${action.description}${
                  isExternalIdentifier(action.name)
                    ? " The call is queued for the integration; a run succeeds once it is queued."
                    : ""
                }${action.properties.length ? "" : " It takes no input."}`
              : "Choose an action to fill in its input."}
          </p>
          {draft.input.map((mapping, index) => (
            <div className="automations-row" key={index}>
              <select
                aria-label={`Input ${index + 1} property`}
                value={mapping.property}
                onChange={(e) => setInput(index, { ...mapping, property: e.target.value })}
              >
                {action?.properties.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                    {p.required ? " (required)" : ""}
                  </option>
                ))}
              </select>
              <select
                aria-label={`Input ${index + 1} source`}
                value={"field" in mapping ? `field:${mapping.field}` : "literal"}
                onChange={(e) =>
                  setInput(
                    index,
                    e.target.value === "literal"
                      ? { property: mapping.property, value: "" }
                      : { property: mapping.property, field: e.target.value.slice(6) },
                  )
                }
              >
                <option value="literal">Fixed value</option>
                {event?.fields.map((f) => (
                  <option key={f.name} value={`field:${f.name}`}>
                    Event field {f.name}
                  </option>
                ))}
              </select>
              {!("field" in mapping) && (
                <input
                  aria-label={`Input ${index + 1} value`}
                  value={show(mapping.value)}
                  onChange={(e) =>
                    setInput(index, {
                      property: mapping.property,
                      value: coerce(e.target.value, types(action?.properties, mapping.property)),
                    })
                  }
                />
              )}
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove input ${index + 1}`}
                title="Remove input"
                onClick={() =>
                  onChange({ ...draft, input: draft.input.filter((_, i) => i !== index) })
                }
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="quiet"
            disabled={!action?.properties.length || draft.input.length >= 30}
            onClick={() =>
              onChange({
                ...draft,
                input: [...draft.input, { property: action!.properties[0]!.name, value: "" }],
              })
            }
          >
            <Plus size={14} aria-hidden="true" />
            Add input
          </button>
        </fieldset>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
          />
          Enabled
        </label>
      </fieldset>
      <div className="automations-result" ref={result}>
        {!preview && (
          <p className="automations-hint" id="automations-publish-help">
            {ready
              ? "Validate to check this automation and turn on Publish."
              : "Choose an event and an action, then validate to turn on Publish."}
          </p>
        )}
        {error && (
          <div className="notice danger" role="alert">
            <Warning size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
        {report && (
          <section aria-label="Preview">
            {report.issues.length > 0 ? (
              <div className="notice danger" role="alert">
                <Warning size={16} aria-hidden="true" />
                <div>
                  <strong>Needs changes</strong>
                  <ul className="automations-issues">
                    {report.issues.map((issue) => (
                      <li key={issue}>{issue}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : blockers.length > 0 ? (
              <div className="notice warn" role="status">
                <Warning size={16} aria-hidden="true" />
                <div>
                  <strong>
                    This automation is ready, but another one blocks publishing
                  </strong>
                  <ul className="automations-issues">
                    {blockers.map((blocker) => (
                      <li key={blocker.id}>
                        {blocker.name}: {blocker.issues.join("; ")}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <div className="notice success" role="status">
                <Check size={16} aria-hidden="true" />
                <strong>Ready to publish</strong>
              </div>
            )}
            <ul className="automations-checks">
              {check(
                "event",
                report.event.resolved,
                <>
                  Event <code>{report.event.type || "none"}</code>{" "}
                  {report.event.resolved ? "found" : "not found"}
                </>,
              )}
              {check(
                "action",
                report.action.resolved,
                <>
                  Action <code>{report.action.name || "none"}</code>{" "}
                  {report.action.resolved ? "found" : "not found"}
                </>,
              )}
              {report.conditions.map((c, i) =>
                check(
                  `c${i}`,
                  c.resolved,
                  <>
                    Condition on <code>{c.field}</code>{" "}
                    {c.resolved ? "resolves" : "does not resolve"}
                  </>,
                ),
              )}
              {report.input.map((m, i) =>
                check(
                  `m${i}`,
                  m.resolved,
                  <>
                    Input <code>{m.property}</code> from{" "}
                    {m.source === "literal" ? "a fixed value" : <code>{m.source}</code>}{" "}
                    {m.resolved ? "maps" : "does not map"}
                  </>,
                ),
              )}
              {check(
                "member",
                report.responsibleMember.permitted || !report.action.resolved,
                <>
                  Runs as {report.responsibleMember.name ?? "an unknown member"}
                  {!report.responsibleMember.permitted &&
                    report.action.resolved &&
                    ", who lacks the action's permission"}
                </>,
              )}
            </ul>
          </section>
        )}
      </div>
      <div className="dialog-actions">
        {onRemove && (
          <button className="danger" type="button" {...whenIdle(onRemove)}>
            Remove
          </button>
        )}
        <button className="quiet" type="button" {...whenIdle(onClose)}>
          Cancel
        </button>
        <button disabled={!ready} aria-disabled={busy || undefined}>
          Validate
        </button>
        <button
          type="button"
          className="primary"
          aria-describedby={preview ? undefined : "automations-publish-help"}
          disabled={!preview?.valid}
          {...whenIdle(onPublish)}
        >
          Publish
        </button>
      </div>
    </form>
  );
}

/**
 * One published automation in the host's record panel, read-only. The
 * notification a member gets when their AI client publishes a rule opens here.
 */
function AutomationRecord({
  reference,
  actions,
  records,
  presentation,
  onUnavailable,
}: RecordPageProps) {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    actions
      .execute("automations.configuration.get", {})
      .then((raw) => {
        if (cancelled) return;
        const loaded = AutomationsState.parse(raw);
        setState(loaded);
        setError("");
        onUnavailable?.(
          !loaded.content.automations.some((a) => a.id === reference.id),
        );
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(errorText(cause));
        if (isUnavailable(cause)) onUnavailable?.();
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, records.revision, onUnavailable]);
  if (error)
    return (
      <p className="notice danger" role="alert">
        <span>{error}</span>
      </p>
    );
  if (!state)
    return (
      <p className="module-status" role="status">
        Loading automation…
      </p>
    );
  const rule = state.content.automations.find((a) => a.id === reference.id);
  if (!rule)
    return (
      <p className="notice" role="status">
        This automation is no longer published. Publication history in
        Automations lists the earlier revisions.
      </p>
    );
  return (
    <div className="automations-page">
      <RuleDetails
        rule={rule}
        responsible={
          state.members.find((m) => m.id === rule.responsibleMemberId)?.name
        }
        stat={state.stats.find(
          (s) => s.automationId === rule.id && s.revisionId === state.current?.id,
        )}
        Title={presentation === "full" ? "h1" : "h3"}
      />
    </div>
  );
}

function ScheduleDetails({
  job,
  responsible,
}: {
  job: ScheduledJob;
  responsible: string | undefined;
}) {
  return (
    <>
      <h2 id="automations-dialog-title">{job.name}</h2>
      <dl className="record-properties">
        <dt>Status</dt>
        <dd>
          <span
            className={
              job.pausedAt
                ? "badge warn"
                : job.enabled
                  ? "badge success"
                  : "badge"
            }
          >
            {job.pausedAt ? "Paused" : job.enabled ? "Enabled" : "Disabled"}
          </span>
          {job.pausedReason && <small>{job.pausedReason}</small>}
        </dd>
        <dt>Schedule</dt>
        <dd>
          {job.scheduleKind === "cron" ? (
            <>
              <code>{job.cronExpression}</code> ({job.timeZone})
            </>
          ) : (
            <>Once ({job.runAt ?? "unscheduled"})</>
          )}
        </dd>
        <dt>Mode &amp; target</dt>
        <dd>
          <code>{job.mode}</code> · <code>{job.executionTarget}</code>
        </dd>
        {job.agentId && (
          <>
            <dt>{job.mode === "script" ? "Wake agent" : "Agent"}</dt>
            <dd>
              <code>{job.agentId}</code>
            </dd>
          </>
        )}
        <dt>Thread mode</dt>
        <dd>
          <code>{job.threadMode}</code>
          {job.threadKey && (
            <>
              {" "}
              (<code>{job.threadKey}</code>)
            </>
          )}
        </dd>
        <dt>Next run</dt>
        <dd>
          {job.nextRunAt ? (
            <time dateTime={job.nextRunAt}>{formatDateTime(job.nextRunAt)}</time>
          ) : (
            "—"
          )}
        </dd>
        <dt>Runs as</dt>
        <dd>
          <Member name={responsible} />
        </dd>
      </dl>
    </>
  );
}

function ScheduleCreateForm({
  draft,
  busy,
  error,
  onChange,
  onSubmit,
  onClose,
}: {
  draft: ScheduleDraft;
  busy: boolean;
  error: string;
  onChange(next: ScheduleDraft): void;
  onSubmit(): void;
  onClose(): void;
}) {
  const whenIdle = idleOnly(busy);
  return (
    <form
      className="record-edit-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) onSubmit();
      }}
    >
      <h2 id="automations-dialog-title">New scheduled job</h2>
      <fieldset className="record-fields">
        <label>
          Name
          <input
            required
            maxLength={120}
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          Schedule kind
          <select
            value={draft.scheduleKind}
            onChange={(e) =>
              onChange({
                ...draft,
                scheduleKind: e.target.value as "cron" | "once",
              })
            }
          >
            <option value="cron">Recurring cron (5-field)</option>
            <option value="once">One-shot (once)</option>
          </select>
        </label>
        {draft.scheduleKind === "cron" ? (
          <>
            <label>
              Cron expression
              <input
                required
                placeholder="0 9 * * 1-5"
                value={draft.cronExpression}
                onChange={(e) =>
                  onChange({ ...draft, cronExpression: e.target.value })
                }
              />
            </label>
            <label>
              IANA timezone
              <input
                required
                placeholder="America/New_York"
                value={draft.timeZone}
                onChange={(e) =>
                  onChange({ ...draft, timeZone: e.target.value })
                }
              />
            </label>
          </>
        ) : (
          <>
            <label>
              Timing
              <select
                value={draft.onceMode}
                onChange={(e) =>
                  onChange({
                    ...draft,
                    onceMode: e.target.value as "in" | "at",
                  })
                }
              >
                <option value="in">In N seconds</option>
                <option value="at">At ISO/local timestamp</option>
              </select>
            </label>
            {draft.onceMode === "in" ? (
              <label>
                Delay (seconds)
                <input
                  type="number"
                  min={1}
                  required
                  value={draft.delaySeconds}
                  onChange={(e) =>
                    onChange({ ...draft, delaySeconds: e.target.value })
                  }
                />
              </label>
            ) : (
              <label>
                Run at
                <input
                  type="datetime-local"
                  required
                  value={draft.runAt}
                  onChange={(e) => onChange({ ...draft, runAt: e.target.value })}
                />
              </label>
            )}
          </>
        )}
        <label>
          Mode
          <select
            value={draft.mode}
            onChange={(e) =>
              onChange({ ...draft, mode: e.target.value as "agent" | "script" })
            }
          >
            <option value="agent">Agent</option>
            <option value="script">Script / gatekeeper</option>
          </select>
        </label>
        <label>
          Execution target
          <select
            value={draft.executionTarget}
            onChange={(e) =>
              onChange({
                ...draft,
                executionTarget: e.target.value as "cloud" | "paired_desktop",
              })
            }
          >
            <option value="cloud">Cloud</option>
            <option value="paired_desktop">Paired desktop</option>
          </select>
        </label>
        <label>
          {draft.mode === "agent" ? "Agent ID" : "Wake agent ID (optional)"}
          <input
            required={draft.mode === "agent"}
            placeholder="agent:daily-brief"
            value={draft.agentId}
            onChange={(e) => onChange({ ...draft, agentId: e.target.value })}
          />
        </label>
        <label>
          Thread mode
          <select
            value={draft.threadMode}
            onChange={(e) =>
              onChange({
                ...draft,
                threadMode: e.target.value as "fresh" | "persistent",
              })
            }
          >
            <option value="fresh">Fresh per run</option>
            <option value="persistent">Persistent thread</option>
          </select>
        </label>
        {draft.threadMode === "persistent" && (
          <label>
            Thread key (optional)
            <input
              placeholder="Auto-generated if empty"
              value={draft.threadKey}
              onChange={(e) => onChange({ ...draft, threadKey: e.target.value })}
            />
          </label>
        )}
        <label>
          Prompt
          <textarea
            rows={3}
            value={draft.prompt}
            onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
          />
        </label>
        {draft.mode === "script" && (
          <>
            <label>
              Script path
              <input
                placeholder="./scripts/check.sh"
                value={draft.scriptPath}
                onChange={(e) =>
                  onChange({ ...draft, scriptPath: e.target.value })
                }
              />
            </label>
            <label>
              Command ID (optional)
              <input
                value={draft.commandId}
                onChange={(e) =>
                  onChange({ ...draft, commandId: e.target.value })
                }
              />
            </label>
            <label>
              Working dir (optional)
              <input
                value={draft.workingDir}
                onChange={(e) =>
                  onChange({ ...draft, workingDir: e.target.value })
                }
              />
            </label>
          </>
        )}
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
          />
          Enabled
        </label>
      </fieldset>
      {error && (
        <div className="notice danger" role="alert">
          <Warning size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      <div className="dialog-actions">
        <button className="quiet" type="button" {...whenIdle(onClose)}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Create schedule
        </button>
      </div>
    </form>
  );
}

export const webModule = {
  manifest,
  title: "Automations",
  icon: Lightning,
  description: "Rules that run one action when an event happens.",
  component: AutomationsPage,
  layout: "workspace",
  records: [
    {
      type: "automation",
      title: "Automation",
      component: AutomationRecord,
      fullPage: false,
    },
  ],
} satisfies WebModule;
