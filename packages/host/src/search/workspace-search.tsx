import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import type { RecordReference, WebModule } from "@owneverything/core/web";
import type { WorkspaceSearchPage } from "@owneverything/contracts";
import { readRecordLocation } from "../records/location.ts";
import { useRecordNavigation } from "../records/workspace-records.tsx";
import { WorkspaceDialog } from "../shell/workspace-dialog.tsx";
import { useActionClient } from "../use-action-client.ts";
import {
  buildPaletteCommands,
  filterPaletteCommands,
  supportsFullPageRecord,
  type PaletteCommand,
} from "./command-palette.ts";
import {
  checkedSearchPage,
  searchProviders,
  type SearchProvider,
} from "./providers.ts";

interface Result extends WorkspaceSearchPage {
  loading: boolean;
  failed: boolean;
}

type PaletteItem =
  | { kind: "command"; key: string; command: PaletteCommand }
  | {
      kind: "record";
      key: string;
      row: WorkspaceSearchPage["rows"][number];
    };

const limit = 20;

export function WorkspaceSearch({
  modules,
}: {
  modules: readonly WebModule[];
}) {
  const router = useRouter();
  const location = useRouterState({ select: (state) => state.location });
  const actions = useActionClient();
  const records = useRecordNavigation();
  const providers = useMemo(
    () => searchProviders(modules, actions?.permissions ?? []),
    [modules, actions],
  );
  const openRecordTarget = readRecordLocation(location.search);
  const openRecordReference =
    openRecordTarget.state === "open" ? openRecordTarget.reference : undefined;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");
  const [results, setResults] = useState<Record<string, Result>>({});
  const [reload, setReload] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [shortcutHint, setShortcutHint] = useState("⌘K");
  useEffect(() => {
    if (!/Mac|iPhone|iPad/.test(navigator.platform)) setShortcutHint("Ctrl K");
  }, []);
  const epoch = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const available = Boolean(actions && records);
  const selected = useMemo(
    () => providers.filter((provider) => !scope || provider.id === scope),
    [providers, scope],
  );
  const text = query.trim();
  const activeModule = modules.find(
    (module) => module.manifest.name === location.pathname.split("/")[1],
  )?.manifest.name;

  const allCommands = useMemo(
    () =>
      buildPaletteCommands({
        modules,
        permissions: actions?.permissions ?? [],
        openRecordReference,
        activeModule,
      }),
    [modules, actions?.permissions, openRecordReference, activeModule],
  );
  const filteredCommands = useMemo(
    () => (scope ? [] : filterPaletteCommands(allCommands, text)),
    [allCommands, scope, text],
  );

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = filteredCommands.map((command) => ({
      kind: "command",
      key: `cmd:${command.id}`,
      command,
    }));
    if (text) {
      for (const provider of selected) {
        const result = results[provider.id];
        for (const row of result?.rows ?? []) {
          items.push({
            kind: "record",
            key: `rec:${provider.id}:${JSON.stringify(row.reference)}`,
            row,
          });
        }
      }
    }
    return items;
  }, [filteredCommands, text, selected, results]);

  const clampedActiveIndex =
    paletteItems.length > 0
      ? Math.min(activeIndex, paletteItems.length - 1)
      : -1;
  const activeItem =
    clampedActiveIndex >= 0 ? paletteItems[clampedActiveIndex] : undefined;
  // The field keeps focus while the arrow keys move through the items, so
  // each item has an id the field can name as the active one.
  const listId = useId();
  const itemIds = useMemo(
    () =>
      new Map(
        paletteItems.map((item, index) => [item.key, `${listId}-${index}`]),
      ),
    [paletteItems, listId],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, scope, open]);

  useEffect(() => {
    if (!open || !activeItem) return;
    itemRefs.current
      .get(activeItem.key)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeItem]);

  const runCommandRef = useRef<(command: PaletteCommand) => void>(() => {});

  useEffect(() => {
    if (!available) return;
    function shortcut(event: KeyboardEvent) {
      if (
        !event.defaultPrevented &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k" &&
        !event.repeat &&
        !document.querySelector("dialog[open]:not(.workspace-record-panel)")
      ) {
        event.preventDefault();
        setOpen(true);
        return;
      }
      if (
        open ||
        event.defaultPrevented ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest('[contenteditable="true"]') !== null ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      if (
        document.querySelector("dialog[open]") ||
        document.querySelector(".oe-popover")
      ) {
        return;
      }
      const pressed = event.key.toLowerCase();
      if (pressed.length !== 1) return;
      const matched = allCommands.find(
        (command) =>
          command.shortcut &&
          command.shortcut.length === 1 &&
          command.shortcut.toLowerCase() === pressed,
      );
      if (!matched) return;
      event.preventDefault();
      runCommandRef.current(matched);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [available, open, allCommands]);

  useEffect(() => {
    if (!open || !available) return;
    const previous = document.activeElement;
    dialog.current?.showModal();
    input.current?.focus();
    return () => {
      dialog.current?.close();
      // Back to where the member was, or to the Search button when that is gone.
      if (
        previous instanceof HTMLElement &&
        previous !== document.body &&
        previous.isConnected
      )
        previous.focus();
      else trigger.current?.focus();
    };
  }, [open, available]);

  useEffect(() => {
    const current = ++epoch.current;
    setResults({});
    if (!open || !text || !actions || !available) return;
    setResults(
      Object.fromEntries(
        selected.map((provider) => [
          provider.id,
          { rows: [], nextCursor: null, loading: true, failed: false },
        ]),
      ),
    );
    const timer = setTimeout(() => {
      for (const provider of selected) {
        void Promise.resolve()
          .then(() =>
            provider.contribution.search({ query: text, limit, actions }),
          )
          .then((value) => {
            if (current !== epoch.current) return;
            const page = checkedSearchPage(provider, value, limit);
            setResults((previous) => ({
              ...previous,
              [provider.id]: { ...page, loading: false, failed: false },
            }));
          })
          .catch(() => {
            if (current === epoch.current)
              setResults((previous) => ({
                ...previous,
                [provider.id]: {
                  rows: [],
                  nextCursor: null,
                  loading: false,
                  failed: true,
                },
              }));
          });
      }
    }, 180);
    return () => {
      clearTimeout(timer);
      epoch.current++;
    };
  }, [actions, available, open, text, selected, reload]);

  async function more(provider: SearchProvider) {
    const result = results[provider.id];
    if (!actions || !result?.nextCursor || result.loading) return;
    const current = epoch.current;
    setResults((previous) => ({
      ...previous,
      [provider.id]: { ...result, loading: true, failed: false },
    }));
    try {
      const page = checkedSearchPage(
        provider,
        await provider.contribution.search({
          query: text,
          limit,
          cursor: result.nextCursor,
          actions,
        }),
        limit,
      );
      if (page.nextCursor === result.nextCursor)
        throw new Error("Search cursor did not advance");
      if (current !== epoch.current) return;
      const existing = new Set(
        result.rows.map((row) => JSON.stringify(row.reference)),
      );
      setResults((previous) => ({
        ...previous,
        [provider.id]: {
          rows: [
            ...result.rows,
            ...page.rows.filter(
              (row) => !existing.has(JSON.stringify(row.reference)),
            ),
          ],
          nextCursor: page.nextCursor,
          loading: false,
          failed: false,
        },
      }));
    } catch {
      if (current === epoch.current)
        setResults((previous) => ({
          ...previous,
          [provider.id]: { ...result, loading: false, failed: true },
        }));
    }
  }

  function runCommand(command: PaletteCommand) {
    if (!actions || !records) return;
    setOpen(false);
    void command.run({
      actions,
      records,
      navigate: (to) => {
        if (to.includes("?") || to.includes("#")) {
          void router.navigate({ href: to });
        } else {
          void router.navigate({ to });
        }
      },
    });
  }
  runCommandRef.current = runCommand;

  function openRecord(reference: RecordReference) {
    setOpen(false);
    records!.open(reference);
  }

  function openRecordFullPage(reference: RecordReference) {
    setOpen(false);
    if (records?.openFullPage) {
      records.openFullPage(reference);
    } else {
      records?.open(reference);
    }
  }

  function setItemRef(key: string, node: HTMLButtonElement | null) {
    if (node) itemRefs.current.set(key, node);
    else itemRefs.current.delete(key);
  }

  if (!available) return null;
  // The lists the field controls: the commands, then each source that has rows.
  const listIds =
    [
      ...(filteredCommands.length > 0 ? [`${listId}-commands`] : []),
      ...(text
        ? selected
            .filter((provider) => results[provider.id]?.rows.length)
            .map((provider) => `${listId}-${provider.id}`)
        : []),
    ].join(" ") || undefined;
  const loading = Object.values(results).some((result) => result.loading);
  // Every source answered and none has a row, and no command matches either.
  const nothingFound =
    filteredCommands.length === 0 &&
    selected.length > 0 &&
    selected.every((provider) => {
      const result = results[provider.id];
      return (
        result && !result.loading && !result.failed && !result.rows.length
      );
    });

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="workspace-search-trigger"
        aria-label="Search workspace"
        aria-keyshortcuts="Control+K Meta+K Control+Shift+K Meta+Shift+K"
        onClick={() => setOpen(true)}
      >
        <MagnifyingGlass size={16} />
        <span>Search</span>
        <kbd aria-hidden="true">{shortcutHint}</kbd>
      </button>
      {open && (
        <WorkspaceDialog
          ref={dialog}
          className="workspace-search-panel"
          aria-labelledby="workspace-search-title"
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
        >
          <h2 id="workspace-search-title" className="sr-only">
            Search workspace
          </h2>
          <div className="workspace-search-controls">
            <input
              ref={input}
              autoFocus
              type="search"
              role="combobox"
              aria-expanded={paletteItems.length > 0}
              aria-controls={listIds}
              aria-activedescendant={
                activeItem ? itemIds.get(activeItem.key) : undefined
              }
              aria-autocomplete="list"
              aria-label="Search workspace records"
              placeholder="Search or jump to…"
              maxLength={200}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                  return;
                }
                if (event.key === "ArrowDown") {
                  if (paletteItems.length === 0) return;
                  event.preventDefault();
                  setActiveIndex((index) => {
                    const current = Math.max(
                      0,
                      Math.min(index, paletteItems.length - 1),
                    );
                    return (current + 1) % paletteItems.length;
                  });
                  return;
                }
                if (event.key === "ArrowUp") {
                  if (paletteItems.length === 0) return;
                  event.preventDefault();
                  setActiveIndex((index) => {
                    const current = Math.max(
                      0,
                      Math.min(index, paletteItems.length - 1),
                    );
                    return (
                      (current - 1 + paletteItems.length) % paletteItems.length
                    );
                  });
                  return;
                }
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  if (!activeItem) return;
                  event.preventDefault();
                  if (activeItem.kind === "command") {
                    runCommand(activeItem.command);
                  } else {
                    openRecord(activeItem.row.reference);
                  }
                }
              }}
            />
            <select
              aria-label="Search in"
              value={scope}
              onChange={(event) => setScope(event.target.value)}
            >
              <option value="">All sources</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.contribution.title}
                </option>
              ))}
            </select>
          </div>
          {!text ? (
            <>
              {filteredCommands.length > 0 && (
                <section
                  className="workspace-search-group"
                  aria-label="Quick actions & navigation"
                >
                  <header>
                    <h3>Quick actions &amp; navigation</h3>
                    <small>{filteredCommands.length}</small>
                  </header>
                  <div
                    id={`${listId}-commands`}
                    role="listbox"
                    aria-label="Quick actions & navigation"
                  >
                    {filteredCommands.map((command) => {
                      const itemKey = `cmd:${command.id}`;
                      const isActive = activeItem?.key === itemKey;
                      return (
                        <button
                          key={itemKey}
                          ref={(node) => setItemRef(itemKey, node)}
                          id={itemIds.get(itemKey)}
                          role="option"
                          aria-selected={isActive}
                          type="button"
                          className={`workspace-search-command${isActive ? " is-active" : ""}`}
                          data-active={isActive ? "true" : undefined}
                          onClick={() => runCommand(command)}
                        >
                          <span className="workspace-search-command-title">
                            {command.title}
                          </span>
                          {command.shortcut && <kbd>{command.shortcut}</kbd>}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
              <p className="workspace-search-hint">
                Search the installed sources you can access. Open a result to
                inspect it without leaving your current page.
              </p>
            </>
          ) : (
            <>
              <p
                className={loading ? "workspace-search-status" : "sr-only"}
                role="status"
              >
                {loading ? "Searching…" : "Search complete"}
              </p>
              {nothingFound && (
                <p className="workspace-search-empty">
                  No results for “{text}”
                  {scope
                    ? ` in ${selected[0]!.contribution.title.toLowerCase()}. Try a different word, or search all sources.`
                    : ". Try a different word."}
                </p>
              )}
              {!scope && filteredCommands.length > 0 && (
                <section
                  className="workspace-search-group"
                  aria-label="Commands"
                >
                  <header>
                    <h3>Commands</h3>
                    <small>{filteredCommands.length}</small>
                  </header>
                  <div
                    id={`${listId}-commands`}
                    role="listbox"
                    aria-label="Commands"
                  >
                    {filteredCommands.map((command) => {
                      const itemKey = `cmd:${command.id}`;
                      const isActive = activeItem?.key === itemKey;
                      return (
                        <button
                          key={itemKey}
                          ref={(node) => setItemRef(itemKey, node)}
                          id={itemIds.get(itemKey)}
                          role="option"
                          aria-selected={isActive}
                          type="button"
                          className={`workspace-search-command${isActive ? " is-active" : ""}`}
                          data-active={isActive ? "true" : undefined}
                          onClick={() => runCommand(command)}
                        >
                          <span className="workspace-search-command-title">
                            {command.title}
                          </span>
                          {command.shortcut && <kbd>{command.shortcut}</kbd>}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
              {/* When no source has a match, the sentence above says so once. A chosen source keeps its group. */}
              {(nothingFound && !scope ? [] : selected).map((provider) => {
                const result = results[provider.id];
                const finished = result && !result.loading && !result.failed;
                return (
                  <section
                    className="workspace-search-group"
                    key={provider.id}
                    aria-label={`${provider.contribution.title} results`}
                  >
                    <header>
                      <h3>{provider.contribution.title}</h3>
                      {finished && (
                        <small>
                          {result.rows.length
                            ? `${result.rows.length}${result.nextCursor ? "+" : ""}`
                            : "No matches."}
                        </small>
                      )}
                    </header>
                    {result && result.rows.length > 0 && (
                      <div
                        id={`${listId}-${provider.id}`}
                        role="listbox"
                        aria-label={provider.contribution.title}
                      >
                        {result.rows.map((row) => {
                          const itemKey = `rec:${provider.id}:${JSON.stringify(row.reference)}`;
                          const isActive = activeItem?.key === itemKey;
                          const canOpenFullPage =
                            Boolean(records?.openFullPage) &&
                            supportsFullPageRecord(modules, row.reference);
                          return (
                            <div
                              key={itemKey}
                              role="none"
                              className={`workspace-search-result-row${isActive ? " is-active" : ""}`}
                              data-active={isActive ? "true" : undefined}
                            >
                              <button
                                ref={(node) => setItemRef(itemKey, node)}
                                id={itemIds.get(itemKey)}
                                role="option"
                                aria-selected={isActive}
                                type="button"
                                className="workspace-search-result"
                                onClick={() => openRecord(row.reference)}
                              >
                                <strong>{row.title}</strong>
                                {row.description && (
                                  <span>{row.description}</span>
                                )}
                              </button>
                              {canOpenFullPage && (
                                <button
                                  type="button"
                                  className="workspace-search-result-fullpage"
                                  aria-label={`Open ${row.title} in full page`}
                                  title={`Open ${row.title} in full page`}
                                  onClick={() =>
                                    openRecordFullPage(row.reference)
                                  }
                                >
                                  <ArrowSquareOut size={15} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {result?.failed && (
                      <p className="workspace-search-error" role="alert">
                        Unable to search{" "}
                        {provider.contribution.title.toLowerCase()}.{" "}
                        <button
                          type="button"
                          onClick={() => setReload((value) => value + 1)}
                        >
                          Retry search
                        </button>
                      </p>
                    )}
                    {result?.nextCursor && (
                      <button
                        type="button"
                        aria-disabled={result.loading}
                        className="workspace-search-more"
                        onClick={() => void more(provider)}
                      >
                        More {provider.contribution.title.toLowerCase()}
                      </button>
                    )}
                  </section>
                );
              })}
            </>
          )}
        </WorkspaceDialog>
      )}
    </>
  );
}
