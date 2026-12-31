import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams, useRouter } from "@tanstack/react-router";
import {
  UiPluginView,
  type UiPluginRevisionSummary,
} from "@owneverything/contracts";
import { errorText } from "@owneverything/core/web";
import { filterEnabledModules, useHostContext } from "../context.ts";
import { iconForCustomModule } from "../custom-module-icons.ts";
import { useActionClient } from "../use-action-client.ts";
import {
  UiPluginSandboxFrame,
  diffUiPluginCapabilities,
} from "../ui-plugin-frame.tsx";

/** Mount at `/ui/$slug`: `createFileRoute("/ui/$slug")({ ...uiPluginRoute })`. */
export const uiPluginRoute = {
  head: ({ params }: { params: { slug: string } }) => ({
    meta: [{ title: `${params.slug} · UI Plugin · OwnEverything` }],
  }),
  component: UiPluginPage,
};

function newMutationKey(prefix: string): string {
  const id =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}:${id}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function UiPluginPage() {
  const { slug = "" } = useParams({ strict: false });
  const location = useLocation();
  const router = useRouter();
  const { host, workspace } = useHostContext();
  const actions = useActionClient();
  const canManage = workspace.permissions.includes("app:manage");

  const manageMode = useMemo(() => {
    if (!canManage) return false;
    const rawSearch = location.searchStr ?? "";
    const params = new URLSearchParams(
      rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch,
    );
    return params.get("manage") === "1" || params.get("manage") === "true";
  }, [canManage, location.searchStr]);

  const [plugin, setPlugin] = useState<UiPluginView | null>(null);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [previewingDraft, setPreviewingDraft] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [remountNonce, setRemountNonce] = useState(0);
  const loadSeqRef = useRef(0);

  const enabledModules = useMemo(
    () =>
      filterEnabledModules(
        host.modules,
        workspace.enabledApps,
        workspace.customModules,
      ),
    [host.modules, workspace.enabledApps, workspace.customModules],
  );
  const allowedModuleNames = useMemo(
    () => new Set(enabledModules.map((m) => m.manifest.name)),
    [enabledModules],
  );

  const loadPlugin = useCallback(
    async (revisionId?: string | null) => {
      if (!actions || !slug) {
        setLoading(false);
        return;
      }
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const raw = await actions.execute("workspace.uiPlugin.get", {
          slug,
          includeSource: canManage,
          ...(revisionId ? { revisionId } : {}),
        });
        if (seq !== loadSeqRef.current) return;
        const parsed = UiPluginView.parse(raw);
        setPlugin(parsed);
        const resolvedId =
          revisionId ??
          parsed.selectedRevision?.id ??
          parsed.latestDraftRevision?.id ??
          parsed.activeRevision?.id ??
          null;
        setSelectedRevisionId(resolvedId);
        if (
          manageMode ||
          (!parsed.enabled && parsed.latestDraftRevision && canManage)
        ) {
          setDrawerOpen(true);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(errorText(err));
        setPlugin(null);
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [actions, slug, canManage, manageMode],
  );

  useEffect(() => {
    setPlugin(null);
    setSelectedRevisionId(null);
    setPreviewingDraft(false);
    setConfirmingDelete(false);
    setDrawerOpen(manageMode);
    void loadPlugin();
  }, [loadPlugin, manageMode]);

  const activeRev = plugin?.activeRevision ?? null;
  const activeRevNumber = activeRev?.revisionNumber ?? 0;

  // Single authoritative reviewed revision: source, capability diff, proposed
  // metadata diff, SHA-256, synthetic preview, Approve, and Discard all bind to
  // this exact revision so an owner can never inspect one revision and approve another.
  const reviewedRevision: UiPluginRevisionSummary | null = useMemo(() => {
    if (!plugin) return null;
    if (selectedRevisionId) {
      return (
        plugin.revisions.find((r) => r.id === selectedRevisionId) ??
        plugin.selectedRevision ??
        null
      );
    }
    return plugin.latestDraftRevision ?? plugin.activeRevision ?? plugin.revisions[0] ?? null;
  }, [plugin, selectedRevisionId]);

  const reviewedSourceReady = Boolean(
    reviewedRevision &&
      plugin?.selectedRevision &&
      plugin.selectedRevision.id === reviewedRevision.id &&
      !loading,
  );

  const canApproveReviewed = Boolean(
    canManage &&
      reviewedRevision &&
      reviewedSourceReady &&
      reviewedRevision.status === "draft" &&
      reviewedRevision.revisionNumber > activeRevNumber,
  );

  const canDiscardReviewed = Boolean(
    canManage &&
      reviewedRevision &&
      reviewedSourceReady &&
      reviewedRevision.status === "draft",
  );

  async function handleApproveReviewed() {
    if (!actions || !plugin || !reviewedRevision || !canApproveReviewed) return;
    setBusyAction("approve");
    setError(null);
    try {
      const updated = UiPluginView.parse(
        await actions.execute(
          "workspace.uiPlugin.revision.approve",
          {
            pluginId: plugin.id,
            revisionId: reviewedRevision.id,
            expectedVersion: plugin.version,
            contentSha256: reviewedRevision.contentSha256,
            enable: true,
          },
          newMutationKey("ui-plugin-approve"),
        ),
      );
      setPlugin(updated);
      setSelectedRevisionId(updated.activeRevisionId);
      setPreviewingDraft(false);
      setDrawerOpen(false);
      await router.invalidate();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDiscardReviewed() {
    if (!actions || !plugin || !reviewedRevision || !canDiscardReviewed) return;
    setBusyAction("discard");
    setError(null);
    try {
      const updated = UiPluginView.parse(
        await actions.execute(
          "workspace.uiPlugin.revision.discard",
          {
            pluginId: plugin.id,
            revisionId: reviewedRevision.id,
            expectedVersion: plugin.version,
          },
          newMutationKey("ui-plugin-discard"),
        ),
      );
      setPlugin(updated);
      setSelectedRevisionId(
        updated.latestDraftRevision?.id ?? updated.activeRevisionId ?? null,
      );
      setPreviewingDraft(false);
      await router.invalidate();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRollback(rev: UiPluginRevisionSummary) {
    if (!actions || !plugin) return;
    setBusyAction(`rollback:${rev.id}`);
    setError(null);
    try {
      const updated = UiPluginView.parse(
        await actions.execute(
          "workspace.uiPlugin.revision.rollback",
          {
            pluginId: plugin.id,
            revisionId: rev.id,
            expectedVersion: plugin.version,
            contentSha256: rev.contentSha256,
          },
          newMutationKey("ui-plugin-rollback"),
        ),
      );
      setPlugin(updated);
      setSelectedRevisionId(updated.activeRevisionId);
      setPreviewingDraft(false);
      await router.invalidate();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleEnabled(enabled: boolean) {
    if (!actions || !plugin) return;
    setBusyAction("toggle");
    setError(null);
    try {
      const updated = UiPluginView.parse(
        await actions.execute(
          "workspace.uiPlugin.setEnabled",
          {
            pluginId: plugin.id,
            enabled,
            expectedVersion: plugin.version,
          },
          newMutationKey("ui-plugin-toggle"),
        ),
      );
      setPlugin(updated);
      await router.invalidate();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteConfirmed() {
    if (!actions || !plugin) return;
    setBusyAction("delete");
    setError(null);
    try {
      await actions.execute(
        "workspace.uiPlugin.delete",
        {
          pluginId: plugin.id,
          expectedVersion: plugin.version,
        },
        newMutationKey("ui-plugin-delete"),
      );
      await router.invalidate();
      await router.navigate({ to: "/$module", params: { module: "catalog" } });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyAction(null);
      setConfirmingDelete(false);
    }
  }

  if (workspace.mode === "demo") {
    return (
      <section className="module-page">
        <div className="ui-plugin-state-card">
          <h2>Runtime UI Plugins require a live workspace</h2>
          <p>
            Sign in to a persistent workspace to review and run sandboxed UI
            plugins.
          </p>
          <Link to="/" className="button-link">
            Return home
          </Link>
        </div>
      </section>
    );
  }

  if (loading && !plugin) {
    return (
      <section className="ui-plugin-page">
        <div className="ui-plugin-state-card">
          <h2>Loading UI plugin…</h2>
        </div>
      </section>
    );
  }

  if (!plugin) {
    return (
      <section className="ui-plugin-page">
        <div className="ui-plugin-state-card" role="alert">
          <h2>UI plugin unavailable</h2>
          <p>{error ?? `No UI plugin named "${slug}" was found.`}</p>
          <div>
            <Link to="/$module" params={{ module: "catalog" }} className="button-link">
              Open App Catalog
            </Link>
          </div>
        </div>
      </section>
    );
  }

  const Icon = iconForCustomModule(plugin.icon);
  const latestDraft = plugin.latestDraftRevision;
  const previewRevision =
    previewingDraft &&
    reviewedRevision &&
    reviewedRevision.status === "draft" &&
    canManage
      ? reviewedRevision
      : null;

  const renderRevision = manageMode
    ? null
    : previewRevision
      ? previewRevision
      : plugin.enabled && activeRev
        ? activeRev
        : null;
  const renderMode: "live" | "synthetic" = previewRevision
    ? "synthetic"
    : "live";

  const capabilityDiff = reviewedRevision
    ? diffUiPluginCapabilities(
        reviewedRevision.capabilities,
        reviewedRevision.id !== activeRev?.id
          ? (activeRev?.capabilities ?? null)
          : null,
      )
    : [];

  const metadataChanges: Array<{ field: string; from: string; to: string }> = [];
  if (reviewedRevision && reviewedRevision.status === "draft") {
    if (
      reviewedRevision.proposedName &&
      reviewedRevision.proposedName !== plugin.name
    ) {
      metadataChanges.push({
        field: "Name",
        from: plugin.name,
        to: reviewedRevision.proposedName,
      });
    }
    if (
      reviewedRevision.proposedDescription !== undefined &&
      reviewedRevision.proposedDescription !== null &&
      reviewedRevision.proposedDescription !== plugin.description
    ) {
      metadataChanges.push({
        field: "Description",
        from: plugin.description || "(empty)",
        to: reviewedRevision.proposedDescription || "(empty)",
      });
    }
    if (
      reviewedRevision.proposedIcon &&
      reviewedRevision.proposedIcon !== plugin.icon
    ) {
      metadataChanges.push({
        field: "Icon",
        from: plugin.icon,
        to: reviewedRevision.proposedIcon,
      });
    }
  }

  return (
    <section className="ui-plugin-page" aria-label={plugin.name}>
      <header className="ui-plugin-toolbar">
        <div className="ui-plugin-toolbar-left">
          <Icon size={18} aria-hidden="true" />
          <h1>{plugin.name}</h1>
          {manageMode ? (
            <span className="ui-plugin-meta-pill draft">
              Safe manage mode (frame paused)
            </span>
          ) : renderMode === "synthetic" && previewRevision ? (
            <span className="ui-plugin-meta-pill draft">
              Synthetic preview · rev #{previewRevision.revisionNumber}
            </span>
          ) : plugin.enabled && activeRev ? (
            <span className="ui-plugin-meta-pill live">
              Live · rev #{activeRev.revisionNumber}
            </span>
          ) : (
            <span className="ui-plugin-meta-pill draft">Disabled</span>
          )}
        </div>
        <div className="ui-plugin-toolbar-actions">
          {manageMode && (
            <a
              className="button-link quiet"
              href={`/ui/${encodeURIComponent(plugin.slug)}`}
            >
              Exit manage mode
            </a>
          )}
          {renderRevision && (
            <button
              type="button"
              onClick={() => setRemountNonce((n) => n + 1)}
            >
              Reload
            </button>
          )}
          {canManage && !manageMode && reviewedRevision?.status === "draft" && (
            <button
              type="button"
              onClick={() => setPreviewingDraft((prev) => !prev)}
            >
              {previewingDraft
                ? "Exit synthetic preview"
                : `Preview draft #${reviewedRevision.revisionNumber} (synthetic)`}
            </button>
          )}
          {canManage && (
            <button
              type="button"
              className={latestDraft ? "primary" : undefined}
              onClick={() => setDrawerOpen((open) => !open)}
            >
              {drawerOpen
                ? "Close review"
                : latestDraft
                  ? "Review & Approve"
                  : "Revisions"}
            </button>
          )}
        </div>
      </header>

      {canManage && latestDraft && (
        <div className="ui-plugin-draft-banner" role="status">
          <span>
            Unapproved draft <strong>rev #{latestDraft.revisionNumber}</strong> (
            {latestDraft.authoredByActorKind === "agent"
              ? "Personal AI"
              : "Owner"}{" "}
            · {formatBytes(latestDraft.byteSize)})
            {latestDraft.summary ? ` — ${latestDraft.summary}` : ""}
          </span>
          <div className="ui-plugin-draft-banner-actions">
            <button
              type="button"
              className="primary"
              onClick={() => {
                setDrawerOpen(true);
                if (reviewedRevision?.id !== latestDraft.id) {
                  void loadPlugin(latestDraft.id);
                }
              }}
            >
              Review capabilities &amp; source
            </button>
            {!manageMode && (
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(true);
                  setPreviewingDraft(true);
                  if (reviewedRevision?.id !== latestDraft.id) {
                    void loadPlugin(latestDraft.id);
                  }
                }}
              >
                Inspect &amp; Preview
              </button>
            )}
          </div>
        </div>
      )}

      {error && (
        <div style={{ padding: "8px 20px" }}>
          <p className="ui-plugin-error" role="alert">
            {error}
          </p>
        </div>
      )}

      <div className="ui-plugin-canvas">
        {manageMode ? (
          <div className="ui-plugin-state-card">
            <h2>Safe management mode</h2>
            <p>
              The sandboxed plugin frame is not mounted in this view so you can
              inspect revisions, roll back, disable, or delete this plugin
              regardless of plugin code behavior.
            </p>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              {plugin.activeRevisionId && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleToggleEnabled(!plugin.enabled)}
                >
                  {plugin.enabled ? "Disable plugin" : "Enable plugin"}
                </button>
              )}
              <a
                className="button-link quiet"
                href={`/ui/${encodeURIComponent(plugin.slug)}`}
              >
                Open live view
              </a>
            </div>
          </div>
        ) : renderRevision ? (
          <UiPluginSandboxFrame
            key={`${renderRevision.id}:${renderMode}:${remountNonce}`}
            pluginId={plugin.id}
            slug={plugin.slug}
            pluginName={plugin.name}
            revision={renderRevision}
            previewMode={renderMode}
            viewerRole={canManage ? "owner" : "member"}
            allowedModules={allowedModuleNames}
          />
        ) : (
          <div className="ui-plugin-state-card">
            <h2>
              {latestDraft
                ? `Review draft #${latestDraft.revisionNumber} before publishing`
                : "This UI plugin is currently disabled"}
            </h2>
            <p>
              {latestDraft
                ? "Unapproved UI plugins never execute against live workspace data. Inspect the requested capabilities and source code in the Review panel, preview with synthetic sample data, and approve from the Review panel when ready."
                : "Enable this plugin from the Revisions panel to render it for workspace members."}
            </p>
            {canManage && latestDraft && (
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(true);
                    setPreviewingDraft(true);
                    if (reviewedRevision?.id !== latestDraft.id) {
                      void loadPlugin(latestDraft.id);
                    }
                  }}
                >
                  Preview with synthetic data
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    setDrawerOpen(true);
                    if (reviewedRevision?.id !== latestDraft.id) {
                      void loadPlugin(latestDraft.id);
                    }
                  }}
                >
                  Open review panel
                </button>
              </div>
            )}
          </div>
        )}

        {canManage && drawerOpen && (
          <aside className="ui-plugin-drawer" aria-label="UI plugin review">
            <div className="ui-plugin-drawer-head">
              <h2>
                {reviewedRevision
                  ? `Review rev #${reviewedRevision.revisionNumber}`
                  : "Review & Revisions"}
              </h2>
              <button type="button" onClick={() => setDrawerOpen(false)}>
                Close
              </button>
            </div>

            {plugin.description && (
              <p style={{ margin: 0, color: "var(--muted)" }}>
                {plugin.description}
              </p>
            )}

            {metadataChanges.length > 0 && (
              <div className="ui-plugin-section">
                <h3>Proposed presentation changes</h3>
                <ul className="ui-plugin-cap-list">
                  {metadataChanges.map((change) => (
                    <li key={change.field} className="ui-plugin-cap-row">
                      <strong>{change.field}:</strong>{" "}
                      <span style={{ color: "var(--muted)" }}>{change.from}</span>{" "}
                      → <strong>{change.to}</strong>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {reviewedRevision && (
              <div className="ui-plugin-section">
                <h3>
                  {reviewedRevision.status === "draft"
                    ? `Draft #${reviewedRevision.revisionNumber} capability grants`
                    : `Rev #${reviewedRevision.revisionNumber} capability grants`}
                </h3>
                {capabilityDiff.length === 0 ? (
                  <p style={{ margin: 0, color: "var(--muted)" }}>
                    No workspace actions requested (static UI only).
                  </p>
                ) : (
                  <ul className="ui-plugin-cap-list">
                    {capabilityDiff.map((item) => {
                      const hasWildcard = Boolean(
                        item.grant.projectIds?.includes("*"),
                      );
                      const isElevatedWrite =
                        item.isWrite &&
                        (item.change === "added" || item.change === "changed");
                      return (
                        <li
                          key={`${item.grant.action}:${item.change}`}
                          className={`ui-plugin-cap-row${isElevatedWrite ? " elevated" : ""}`}
                        >
                          <div className="ui-plugin-cap-row-top">
                            <code>{item.grant.action}</code>
                            <span className={`ui-plugin-cap-diff ${item.change}`}>
                              {item.isWrite ? "write · " : "read · "}
                              {item.change}
                            </span>
                          </div>
                          {item.grant.moduleSlugs && (
                            <small style={{ color: "var(--muted)" }}>
                              Modules: {item.grant.moduleSlugs.join(", ")}
                            </small>
                          )}
                          {item.grant.projectIds && (
                            <small
                              style={{
                                color: hasWildcard
                                  ? "var(--warn)"
                                  : "var(--muted)",
                                fontWeight: hasWildcard ? 600 : 400,
                              }}
                            >
                              Projects:{" "}
                              {hasWildcard
                                ? "* (all workspace projects)"
                                : item.grant.projectIds.join(", ")}
                            </small>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                <div className="ui-plugin-hash">
                  SHA-256: {reviewedRevision.contentSha256}
                </div>
              </div>
            )}

            {reviewedRevision && (
              <div className="ui-plugin-section">
                <h3>Source inspector (rev #{reviewedRevision.revisionNumber})</h3>
                {!reviewedSourceReady || !plugin.selectedRevision ? (
                  <p style={{ margin: 0, color: "var(--muted)" }}>
                    Loading source for rev #{reviewedRevision.revisionNumber}…
                  </p>
                ) : (
                  <>
                    <details open>
                      <summary style={{ cursor: "pointer", fontSize: "12px" }}>
                        index.js (
                        {formatBytes(
                          new TextEncoder().encode(
                            plugin.selectedRevision.jsBody,
                          ).byteLength,
                        )}
                        )
                      </summary>
                      <pre className="ui-plugin-source-pre">
                        {plugin.selectedRevision.jsBody}
                      </pre>
                    </details>
                    {plugin.selectedRevision.cssBody.trim().length > 0 && (
                      <details>
                        <summary style={{ cursor: "pointer", fontSize: "12px" }}>
                          styles.css (
                          {formatBytes(
                            new TextEncoder().encode(
                              plugin.selectedRevision.cssBody,
                            ).byteLength,
                          )}
                          )
                        </summary>
                        <pre className="ui-plugin-source-pre">
                          {plugin.selectedRevision.cssBody}
                        </pre>
                      </details>
                    )}
                  </>
                )}

                {reviewedRevision.status === "draft" && (
                  <div
                    style={{
                      display: "flex",
                      gap: "8px",
                      flexWrap: "wrap",
                      marginTop: "8px",
                    }}
                  >
                    <button
                      type="button"
                      className="primary"
                      disabled={busyAction !== null || !canApproveReviewed}
                      onClick={() => void handleApproveReviewed()}
                    >
                      {busyAction === "approve"
                        ? "Approving…"
                        : `Approve & Publish rev #${reviewedRevision.revisionNumber}`}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null || !canDiscardReviewed}
                      onClick={() => void handleDiscardReviewed()}
                    >
                      {busyAction === "discard" ? "Discarding…" : "Discard draft"}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="ui-plugin-section">
              <h3>Revisions ({plugin.revisions.length})</h3>
              <ul className="ui-plugin-rev-list">
                {plugin.revisions.map((rev) => {
                  const isActive = plugin.activeRevisionId === rev.id;
                  return (
                    <li key={rev.id} className="ui-plugin-rev-item">
                      <div>
                        <strong>rev #{rev.revisionNumber}</strong>{" "}
                        <span className="ui-plugin-meta-pill">
                          {isActive ? "active" : rev.status}
                        </span>
                        {rev.summary && (
                          <div style={{ color: "var(--muted)", fontSize: "11px" }}>
                            {rev.summary}
                          </div>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: "6px" }}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRevisionId(rev.id);
                            void loadPlugin(rev.id);
                          }}
                          disabled={reviewedRevision?.id === rev.id && reviewedSourceReady}
                        >
                          View
                        </button>
                        {rev.status === "approved" && !isActive && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleRollback(rev)}
                          >
                            Rollback
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            <div className="ui-plugin-section">
              <h3>Controls</h3>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {plugin.activeRevisionId && (
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleToggleEnabled(!plugin.enabled)}
                  >
                    {plugin.enabled ? "Disable plugin" : "Enable plugin"}
                  </button>
                )}
                {!confirmingDelete ? (
                  <button
                    type="button"
                    style={{ color: "var(--danger)" }}
                    disabled={busyAction !== null}
                    onClick={() => setConfirmingDelete(true)}
                  >
                    Delete plugin
                  </button>
                ) : (
                  <div
                    role="alert"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <span style={{ fontSize: "12px", color: "var(--danger)" }}>
                      Delete "{plugin.name}" and all revisions?
                    </span>
                    <button
                      type="button"
                      style={{
                        borderColor: "var(--danger)",
                        color: "var(--danger)",
                      }}
                      disabled={busyAction !== null}
                      onClick={() => void handleDeleteConfirmed()}
                    >
                      {busyAction === "delete" ? "Deleting…" : "Confirm delete"}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => setConfirmingDelete(false)}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}
