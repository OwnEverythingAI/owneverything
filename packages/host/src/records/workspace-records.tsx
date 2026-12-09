import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultStringifySearch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { ArrowsOutSimple } from "@phosphor-icons/react/ArrowsOutSimple";
import { ArrowsInSimple } from "@phosphor-icons/react/ArrowsInSimple";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { X } from "@phosphor-icons/react/X";
import type { RecordNavigation, WebModule } from "@owneverything/core/web";
import { RecordReference } from "@owneverything/contracts";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { useActionClient } from "../use-action-client.ts";
import { useEmbedRenderer } from "../embeds/embed-renderer.tsx";
import { useRecordMentionAdapter } from "./mention-adapter.tsx";
import { useRecordDraftGuard } from "./draft-guard.tsx";
import { ExternalLinksSection } from "./external-links-section.tsx";
import {
  readRecordLocation,
  withRecord,
  type WorkspaceSearch,
} from "./location.ts";

interface HostRecordNavigation extends RecordNavigation {
  /** Host-only invalidation for successful composer submissions. */
  changed(): void;
}
const RecordContext = createContext<HostRecordNavigation | undefined>(
  undefined,
);
export const useRecordNavigation = () => useContext(RecordContext);

/** Presentation adapter. Business data is loaded only by module contributions. */
export function WorkspaceRecords({
  children,
  modules,
}: {
  children: ReactNode;
  modules: readonly WebModule[];
}) {
  const router = useRouter();
  const location = useRouterState({ select: (state) => state.location });
  const target = readRecordLocation(location.search);
  const opened = target.state !== "closed";
  const expanded = target.state === "open" && target.expanded;
  const dialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const pushedKey = useRef<string | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const actions = useActionClient();
  const confirm = useConfirmation();

  const recordHref = useCallback(
    (search: WorkspaceSearch) => {
      const current = router.state.location;
      const stringify =
        router.options.stringifySearch ?? defaultStringifySearch;
      return (
        current.pathname +
        stringify(search) +
        (current.hash ? `#${current.hash.replace(/^#/, "")}` : "")
      );
    },
    [router],
  );
  const reference = target.state === "open" ? target.reference : undefined;
  const recordKey = reference ? JSON.stringify(reference) : "invalid";
  const draft = useRecordDraftGuard(recordKey);
  // Set by the record's own view when it has nothing to show. The sections
  // other modules add are then left out, so nothing describes a missing record.
  const [unavailableKey, setUnavailableKey] = useState<string>();
  const unavailable = unavailableKey === recordKey;
  const reportUnavailable = useCallback(
    (value = true) => setUnavailableKey(value ? recordKey : undefined),
    [recordKey],
  );
  const { confirmDiscard } = draft;
  // Decide about the draft before building the URL. A URL built first carries
  // the search state from before a pending save finished, so its late commit
  // could restore stale filters or undo a later close.
  const close = useCallback(async () => {
    if (!(await confirmDiscard())) return;
    const current = router.state.location;
    if (readRecordLocation(current.search).state === "closed") return;
    if (pushedKey.current && pushedKey.current === current.state.key) {
      router.history.back({ ignoreBlocker: true });
    } else {
      await router.navigate({
        href: recordHref(withRecord(current.search, null)),
        replace: true,
        ignoreBlocker: true,
      });
    }
  }, [router, recordHref, confirmDiscard]);
  const open = useCallback(
    async (reference: RecordReference) => {
      const checked = RecordReference.parse(reference);
      if (
        readRecordLocation(router.state.location.search).state !== "closed" &&
        !(await confirmDiscard())
      )
        return;
      const current = router.state.location;
      const wasOpen = readRecordLocation(current.search).state !== "closed";
      const canReturn = !wasOpen || pushedKey.current === current.state.key;
      await router.navigate({
        href: recordHref(withRecord(current.search, checked)),
        replace: wasOpen,
        ignoreBlocker: true,
      });
      pushedKey.current = canReturn
        ? router.state.location.state.key
        : undefined;
    },
    [router, recordHref, confirmDiscard],
  );
  const changed = useCallback(() => setRevision((value) => value + 1), []);
  const openFullPage = useCallback(
    async (targetReference: RecordReference) => {
      const checked = RecordReference.parse(targetReference);
      if (
        readRecordLocation(router.state.location.search).state !== "closed" &&
        !(await confirmDiscard())
      )
        return;
      pushedKey.current = undefined;
      await router.navigate({
        to: "/$module/$recordType/$recordId",
        params: {
          module: checked.module,
          recordType: checked.type,
          recordId: checked.id,
        },
      });
    },
    [router, confirmDiscard],
  );
  const records = useMemo<HostRecordNavigation>(
    () => ({
      open: (reference: RecordReference) => void open(reference),
      openFullPage: (reference: RecordReference) => void openFullPage(reference),
      close: () => void close(),
      revision,
      changed,
    }),
    [open, openFullPage, close, revision, changed],
  );
  const embedRenderer = useEmbedRenderer(records);
  const recordMentions = useRecordMentionAdapter(records);

  // Expanded, or on a phone, the panel covers the page. What it covers is put
  // out of reach, so Tab and a screen reader stay in the panel. This comes
  // before the effect below, so the page can take focus again when it closes.
  useEffect(() => {
    if (!opened) return;
    const shell = document.querySelector<HTMLElement>(".app-shell");
    if (!shell) return;
    const phone = window.matchMedia("(max-width: 700px)");
    const cover = () => {
      shell.inert = expanded || phone.matches;
    };
    cover();
    phone.addEventListener("change", cover);
    return () => {
      phone.removeEventListener("change", cover);
      shell.inert = false;
    };
  }, [opened, expanded]);

  useEffect(() => {
    if (!opened) return;
    // When the opener is already gone, focus is on the document: there is
    // nothing to return to, and the page takes focus when the panel closes.
    const focused = document.activeElement;
    returnFocus.current =
      focused instanceof HTMLElement && focused !== document.body
        ? focused
        : null;
    const node = dialog.current;
    node?.show();
    node?.focus();
    return () => {
      node?.close();
      if (returnFocus.current?.isConnected) returnFocus.current.focus();
      else document.getElementById("main")?.focus({ preventScroll: true });
    };
  }, [opened]);

  useEffect(() => {
    if (!opened || !expanded) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
    };
  }, [opened, expanded]);

  useEffect(() => {
    if (!opened) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        document.querySelector("dialog[open]:not(.workspace-record-panel)") ||
        document.querySelector(".oe-popover")
      )
        return;
      event.preventDefault();
      void close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [opened, close]);

  const contribution =
    reference &&
    modules
      .find((module) => module.manifest.name === reference.module)
      ?.records?.find((record) => record.type === reference.type);
  const Page = contribution?.component;
  const sections = reference
    ? modules.flatMap((module) =>
        (module.recordSections ?? [])
          .filter(
            (section) =>
              section.target.module === reference.module &&
              section.target.type === reference.type,
          )
          .map((section) => ({ key: module.manifest.name, ...section })),
      )
    : [];
  const timelineContributions = useMemo(
    () =>
      reference && actions
        ? modules.flatMap((module) =>
            (module.recordTimeline ?? []).filter(
              (entry) =>
                entry.target.module === reference.module &&
                (!entry.target.type || entry.target.type === reference.type) &&
                (!entry.permission ||
                  actions.permissions.includes(entry.permission)),
            ),
          )
        : [],
    [modules, reference, actions],
  );
  async function toggleExpanded() {
    if (!reference) return;
    const current = router.state.location;
    const canReturn = pushedKey.current === current.state.key;
    await router.navigate({
      href: recordHref(withRecord(current.search, reference, !expanded)),
      replace: true,
    });
    pushedKey.current = canReturn ? router.state.location.state.key : undefined;
  }

  return (
    <RecordContext.Provider value={records}>
      {children}
      {opened && (
        <dialog
          ref={dialog}
          tabIndex={-1}
          className={`workspace-record-panel${expanded ? " expanded" : ""}`}
          aria-labelledby="workspace-record-title"
          onCancel={(event) => {
            event.preventDefault();
            void close();
          }}
        >
          <header className="workspace-record-header">
            <h2 id="workspace-record-title">
              {contribution?.title ?? "Record"}
            </h2>
            <div className="workspace-record-tools">
              {contribution && contribution.fullPage !== false && reference && (
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => void openFullPage(reference)}
                  aria-label="Open full page"
                  title="Open full page"
                >
                  <ArrowSquareOut size={17} />
                </button>
              )}
              {contribution && (
                <button
                  type="button"
                  className="icon-button"
                  data-panel-expand=""
                  onClick={() => void toggleExpanded()}
                  aria-label={
                    expanded ? "Collapse record panel" : "Expand record panel"
                  }
                  title={expanded ? "Collapse" : "Expand"}
                >
                  {expanded ? (
                    <ArrowsInSimple size={17} />
                  ) : (
                    <ArrowsOutSimple size={17} />
                  )}
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                onClick={() => void close()}
                aria-label="Close record panel"
                title="Close"
              >
                <X size={18} />
              </button>
            </div>
          </header>
          {draft.confirmation}
          <div
            className="workspace-record-body"
            inert={Boolean(draft.confirmation)}
          >
            <RecordErrorBoundary
              key={recordKey}
              fallback={
                <div className="empty-state" role="alert">
                  <h3>This record could not be shown</h3>
                  <p>Close the panel and try opening it again.</p>
                  <button type="button" onClick={() => void close()}>
                    Close panel
                  </button>
                </div>
              }
            >
              {Page && reference ? (
                <Page
                  reference={reference}
                  presentation="peek"
                  {...(actions ? { actions } : {})}
                  records={records}
                  onChanged={changed}
                  onUnavailable={reportUnavailable}
                  draft={draft.guard}
                  {...(confirm ? { confirm } : {})}
                  timelineContributions={timelineContributions}
                  embedRenderer={embedRenderer}
                  recordMentions={recordMentions}
                />
              ) : (
                <div className="empty-state" role="status">
                  <h3>This record view is unavailable.</h3>
                  <p>
                    The link may be incomplete, or its app is not enabled in
                    this workspace.
                  </p>
                  <button type="button" onClick={() => void close()}>
                    Return to workspace
                  </button>
                </div>
              )}
            </RecordErrorBoundary>
            {Page && reference && !unavailable && (
              <ExternalLinksSection
                module={reference.module}
                recordType={reference.type}
                recordId={reference.id}
                actions={actions}
                revision={revision}
              />
            )}
            {Page &&
              reference &&
              !unavailable &&
              sections.map(({ key, title, component: Section }) => (
                <section
                  key={key}
                  className="workspace-record-section"
                  aria-label={title}
                >
                  <h3>{title}</h3>
                  <RecordErrorBoundary
                    key={`${key}:${recordKey}`}
                    fallback={<RecordSectionError />}
                  >
                    <Section
                      reference={reference}
                      {...(actions ? { actions } : {})}
                      records={records}
                      onChanged={changed}
                      {...(confirm ? { confirm } : {})}
                      embedRenderer={embedRenderer}
                      recordMentions={recordMentions}
                    />
                  </RecordErrorBoundary>
                </section>
              ))}
          </div>
        </dialog>
      )}
    </RecordContext.Provider>
  );
}

/** Shows `fallback` in place of a record or section that failed to render. */
export class RecordErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** A section another module adds to a record failed; the record itself still shows. */
export function RecordSectionError() {
  return (
    <p className="notice danger" role="alert">
      This section could not be shown.
    </p>
  );
}
