import { ArrowDown } from "@phosphor-icons/react/ArrowDown";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Check } from "@phosphor-icons/react/Check";
import { CloudArrowUp } from "@phosphor-icons/react/CloudArrowUp";
import { FilmStrip } from "@phosphor-icons/react/FilmStrip";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { PlugsConnected } from "@phosphor-icons/react/PlugsConnected";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import { useEffect, useState } from "react";
import {
  BatchSupersedeStudioPublicationsResult,
  DiscoverStudioDestinationsResult,
  GetStudioAssetPreviewUrlResult,
  ListStudioDestinationsResult,
  ListStudioDraftAssetsResult,
  ListStudioPublicationsResult,
  ListStudioPublisherConnectionsResult,
  RequestStudioAssetUploadResult,
  StudioAssetRecord,
  StudioDestinationRecord,
  StudioDraftAssetRole,
  StudioPublicationRecord,
  StudioPublicationStatus,
  StudioPublisherConnectionRecord,
  StudioSchedulingMode,
  type StudioDraftAssetRecord,
  type StudioDraftRecord,
  type StudioPublicationAssetSnapshot,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type ActionClient,
  type RecordPageProps,
} from "@owneverything/core/web";

export interface MediaStripItem {
  readonly id: string;
  readonly assetId: string;
  readonly kind: "image" | "video" | "audio" | "document";
  readonly filename: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly role: string;
  readonly altText: string | null;
}

export function toMediaStripItemsFromDraftAssets(
  rows: readonly StudioDraftAssetRecord[],
): MediaStripItem[] {
  return rows
    .filter((r) => Boolean(r.asset))
    .map((r) => ({
      id: r.id,
      assetId: r.assetId,
      kind: r.asset!.kind,
      filename: r.asset!.filename,
      mimeType: r.asset!.mimeType,
      byteSize: r.asset!.byteSize,
      role: r.role,
      altText: r.altText,
    }));
}

export function toMediaStripItemsFromSnapshot(
  assets: readonly StudioPublicationAssetSnapshot[],
): MediaStripItem[] {
  return assets.map((a, idx) => ({
    id: `${a.assetId}:${idx}`,
    assetId: a.assetId,
    kind: a.kind,
    filename: a.filename,
    mimeType: a.mimeType,
    byteSize: a.byteSize,
    role: a.role,
    altText: a.altText,
  }));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function computeFileSha256Hex(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Shared media carousel/video preview strip used in Draft Editor,
 * Publications Queue, and the Approvals Inbox Publication Record View.
 * Mints ephemeral signed GET URLs on demand and never persists them.
 */
export function MediaAssetStrip({
  actions,
  items,
  compact = false,
  canEdit = false,
  onMove,
  onDetach,
}: {
  actions: ActionClient;
  items: readonly MediaStripItem[];
  compact?: boolean;
  canEdit?: boolean;
  onMove?(index: number, delta: -1 | 1): void;
  onDetach?(item: MediaStripItem): void;
}) {
  const [urls, setUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    const missing = items.filter((item) => !urls[item.assetId]);
    if (missing.length === 0) return;

    void Promise.all(
      missing.map(async (item) => {
        try {
          const res = GetStudioAssetPreviewUrlResult.parse(
            await actions.execute("studio.asset.previewUrl", {
              id: item.assetId,
              disposition: "inline",
            }),
          );
          if (res.url) {
            return [item.assetId, res.url] as const;
          }
        } catch {
          // Asset may be pending/deleted or storage unconfigured.
        }
        return null;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, string> = {};
      for (const pair of pairs) {
        if (pair) next[pair[0]] = pair[1];
      }
      if (Object.keys(next).length > 0) {
        setUrls((prev) => ({ ...prev, ...next }));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [actions, items, urls]);

  if (items.length === 0) return null;

  return (
    <div
      className={`studio-media-strip${compact ? " compact" : ""}`}
      aria-label="Attached media assets"
    >
      {items.map((item, idx) => {
        const previewUrl = urls[item.assetId];
        return (
          <figure key={item.id} className="studio-media-tile">
            <div className="studio-media-stage">
              {item.kind === "image" && previewUrl ? (
                <img
                  src={previewUrl}
                  alt={item.altText ?? item.filename}
                  loading="lazy"
                />
              ) : item.kind === "video" && previewUrl ? (
                <video
                  src={previewUrl}
                  controls
                  preload="metadata"
                  playsInline
                />
              ) : item.kind === "audio" && previewUrl ? (
                <audio src={previewUrl} controls preload="metadata" />
              ) : (
                <div className="studio-media-placeholder">
                  <FilmStrip size={20} aria-hidden="true" />
                  <span>{item.mimeType}</span>
                </div>
              )}
            </div>
            <figcaption className="studio-media-caption">
              <div className="studio-media-meta">
                <strong title={item.filename}>{item.filename}</strong>
                <span className="studio-muted">
                  {item.role} • {formatBytes(item.byteSize)}
                </span>
              </div>
              {canEdit && (
                <div className="studio-media-controls">
                  {onMove && idx > 0 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${item.filename} earlier`}
                      onClick={() => onMove(idx, -1)}
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                  )}
                  {onMove && idx < items.length - 1 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${item.filename} later`}
                      onClick={() => onMove(idx, 1)}
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                  )}
                  {onDetach && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Detach ${item.filename}`}
                      onClick={() => onDetach(item)}
                    >
                      <Trash size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

/**
 * Draft-level media uploader + attachment manager + quick "Prepare Publication" panel.
 */
export function DraftMediaAndPublishPanel({
  actions,
  draft,
  storageConfigured,
  canWrite,
  canPublish,
  onStatusNotice,
  onOpenPublications,
}: {
  actions: ActionClient;
  draft: StudioDraftRecord;
  storageConfigured: boolean;
  canWrite: boolean;
  canPublish: boolean;
  onStatusNotice(msg: string): void;
  onOpenPublications?: (() => void) | undefined;
}) {
  const [attached, setAttached] = useState<StudioDraftAssetRecord[]>([]);
  const [destinations, setDestinations] = useState<StudioDestinationRecord[]>(
    [],
  );
  const [role, setRole] = useState<StudioDraftAssetRole>("primary");
  const [altText, setAltText] = useState("");
  const [uploading, setUploading] = useState(false);
  const [destId, setDestId] = useState("");
  const [schedMode, setSchedMode] =
    useState<StudioSchedulingMode>("publish_now");
  const [schedLocal, setSchedLocal] = useState("");
  const [pubBusy, setPubBusy] = useState(false);
  const [err, setErr] = useState("");

  async function reloadAssets() {
    try {
      const res = ListStudioDraftAssetsResult.parse(
        await actions.execute("studio.draft.asset.list", { draftId: draft.id }),
      );
      setAttached(res.rows);
    } catch {
      // ignore initial error
    }
  }

  useEffect(() => {
    void reloadAssets();
    void actions
      .execute("studio.destination.list", { enabledOnly: true, limit: 100 })
      .then((res) => {
        const rows = ListStudioDestinationsResult.parse(res).rows;
        setDestinations(rows);
        if (rows[0] && !destId) setDestId(rows[0].id);
      })
      .catch(() => {});
  }, [actions, draft.id]);

  async function handleFileSelect(file: File | null) {
    if (!file) return;
    setUploading(true);
    setErr("");
    try {
      const sha256 = await computeFileSha256Hex(file);
      const reqRes = RequestStudioAssetUploadResult.parse(
        await actions.execute(
          "studio.asset.requestUpload",
          {
            filename: file.name,
            mimeType: file.type || "application/octet-stream",
            byteSize: file.size,
            sha256,
          },
          crypto.randomUUID(),
        ),
      );
      if (!reqRes.uploadUrl) {
        throw new Error("Upload URL was not returned");
      }
      const putRes = await fetch(reqRes.uploadUrl, {
        method: "PUT",
        headers: reqRes.uploadHeaders ?? { "Content-Type": file.type },
        body: file,
      });
      if (!putRes.ok) {
        throw new Error(`Direct upload failed (HTTP ${putRes.status})`);
      }
      const completed = StudioAssetRecord.parse(
        await actions.execute(
          "studio.asset.complete",
          {
            assetId: reqRes.asset.id,
            expectedVersion: reqRes.asset.version,
          },
          crypto.randomUUID(),
        ),
      );
      await actions.execute(
        "studio.draft.asset.attach",
        {
          draftId: draft.id,
          assetId: completed.id,
          role,
          ...(altText.trim() ? { altText: altText.trim() } : {}),
        },
        crypto.randomUUID(),
      );
      setAltText("");
      await reloadAssets();
      onStatusNotice(`Uploaded and attached "${file.name}".`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setUploading(false);
    }
  }

  async function handleMove(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= attached.length) return;
    const next = [...attached];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    setErr("");
    try {
      const res = ListStudioDraftAssetsResult.parse(
        await actions.execute(
          "studio.draft.asset.reorder",
          {
            draftId: draft.id,
            items: next.map((row, idx) => ({ id: row.id, sortOrder: idx })),
          },
          crypto.randomUUID(),
        ),
      );
      setAttached(res.rows);
    } catch (e) {
      setErr(errorText(e));
    }
  }

  async function handleDetach(item: MediaStripItem) {
    setErr("");
    try {
      await actions.execute(
        "studio.draft.asset.detach",
        { draftId: draft.id, assetId: item.assetId },
        crypto.randomUUID(),
      );
      await reloadAssets();
    } catch (e) {
      setErr(errorText(e));
    }
  }

  async function handlePrepare(andQueue: boolean) {
    if (!destId) return;
    setPubBusy(true);
    setErr("");
    try {
      const scheduledFor =
        schedMode === "publish_now"
          ? null
          : schedLocal
            ? new Date(schedLocal).toISOString()
            : draft.scheduledFor;
      const pub = StudioPublicationRecord.parse(
        await actions.execute(
          "studio.publication.prepare",
          {
            draftId: draft.id,
            destinationId: destId,
            schedulingMode: schedMode,
            scheduledFor,
            timeZone: draft.timeZone,
            batchTag: draft.batchTag,
          },
          crypto.randomUUID(),
        ),
      );
      if (andQueue && canPublish) {
        await actions.execute(
          "studio.publication.queue",
          { publicationId: pub.id, expectedVersion: pub.version },
          crypto.randomUUID(),
        );
        onStatusNotice("Prepared and queued publication.");
      } else {
        onStatusNotice("Prepared immutable publication snapshot.");
      }
      onOpenPublications?.();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setPubBusy(false);
    }
  }

  return (
    <div className="studio-media-panel">
      <div className="studio-card-head">
        <strong>Media attachments ({attached.length})</strong>
        {!storageConfigured && (
          <span className="badge">Object storage not configured</span>
        )}
      </div>

      <MediaAssetStrip
        actions={actions}
        items={toMediaStripItemsFromDraftAssets(attached)}
        canEdit={canWrite}
        onMove={(i, d) => void handleMove(i, d)}
        onDetach={(item) => void handleDetach(item)}
      />

      {canWrite && storageConfigured && (
        <div className="studio-form-row">
          <div>
            <label htmlFor="sd-asset-role">Asset role</label>
            <select
              id="sd-asset-role"
              value={role}
              onChange={(e) => setRole(e.target.value as StudioDraftAssetRole)}
              disabled={uploading}
            >
              {StudioDraftAssetRole.options.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="sd-asset-alt">Alt text (optional)</label>
            <input
              id="sd-asset-alt"
              value={altText}
              onChange={(e) => setAltText(e.target.value)}
              disabled={uploading}
              placeholder="Accessible description"
            />
          </div>
          <div>
            <label htmlFor="sd-asset-file">Upload image / video / audio</label>
            <input
              id="sd-asset-file"
              type="file"
              accept="image/*,video/mp4,video/quicktime,video/webm,audio/*,application/pdf,.vtt,.srt"
              disabled={uploading}
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                void handleFileSelect(f);
                e.currentTarget.value = "";
              }}
            />
          </div>
        </div>
      )}

      {destinations.length > 0 && canWrite && (
        <div className="studio-publish-box">
          <strong>Prepare publication</strong>
          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-pub-dest">Destination</label>
              <select
                id="sd-pub-dest"
                value={destId}
                onChange={(e) => setDestId(e.target.value)}
                disabled={pubBusy}
              >
                {destinations.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.displayName} ({d.targetPlatform}
                    {d.dryRunOnly ? " • Dry Run" : " • LIVE"})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sd-pub-mode">Scheduling</label>
              <select
                id="sd-pub-mode"
                value={schedMode}
                onChange={(e) =>
                  setSchedMode(e.target.value as StudioSchedulingMode)
                }
                disabled={pubBusy}
              >
                <option value="publish_now">Publish now</option>
                <option value="schedule_in_oe">Schedule in OwnEverything</option>
                <option value="schedule_in_provider">
                  Schedule in provider
                </option>
              </select>
            </div>
            {schedMode !== "publish_now" && (
              <div>
                <label htmlFor="sd-pub-when">Publish at</label>
                <input
                  id="sd-pub-when"
                  type="datetime-local"
                  value={schedLocal}
                  onChange={(e) => setSchedLocal(e.target.value)}
                  disabled={pubBusy}
                />
              </div>
            )}
          </div>
          <div className="toolbar-actions">
            <button
              type="button"
              className="quiet"
              disabled={pubBusy || !destId}
              onClick={() => void handlePrepare(false)}
            >
              <CloudArrowUp size={14} aria-hidden="true" />
              Prepare snapshot
            </button>
            {canPublish && (
              <button
                type="button"
                className="primary"
                disabled={pubBusy || !destId}
                onClick={() => void handlePrepare(true)}
              >
                <PaperPlaneTilt size={14} aria-hidden="true" />
                Prepare &amp; Queue
              </button>
            )}
          </div>
        </div>
      )}

      {err && (
        <p className="notice danger" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}

/**
 * Studio Publications Queue tab: filterable by batchTag & status, renders inline
 * MediaAssetStrip, supports Batch Supersede, Queue, Cancel, and Uncertain resolution.
 */
export function PublicationsView({
  actions,
  canWrite,
  canPublish,
  onOpenRecord,
  onStatusNotice,
}: {
  actions: ActionClient;
  canWrite: boolean;
  canPublish: boolean;
  onOpenRecord?(id: string): void;
  onStatusNotice(msg: string): void;
}) {
  const [publications, setPublications] = useState<StudioPublicationRecord[]>(
    [],
  );
  const [destinations, setDestinations] = useState<StudioDestinationRecord[]>(
    [],
  );
  const [statusFilter, setStatusFilter] = useState<
    StudioPublicationStatus | "all"
  >("all");
  const [batchFilter, setBatchFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rev, setRev] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setError("");
    void Promise.all([
      actions.execute("studio.publication.list", {
        ...(statusFilter !== "all" ? { status: statusFilter } : {}),
        ...(batchFilter.trim() ? { batchTag: batchFilter.trim() } : {}),
        limit: 100,
      }),
      actions.execute("studio.destination.list", { limit: 100 }),
    ])
      .then(([pubRes, destRes]) => {
        if (cancelled) return;
        setPublications(ListStudioPublicationsResult.parse(pubRes).rows);
        setDestinations(ListStudioDestinationsResult.parse(destRes).rows);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, statusFilter, batchFilter, rev]);

  const destById = new Map(destinations.map((d) => [d.id, d]));

  async function runAction(fn: () => Promise<void>, notice: string) {
    setError("");
    setBusy(true);
    try {
      await fn();
      onStatusNotice(notice);
      setRev((r) => r + 1);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="studio-form-grid">
      <div className="studio-filters">
        <select
          aria-label="Filter publications by status"
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(e.target.value as StudioPublicationStatus | "all")
          }
        >
          <option value="all">All statuses</option>
          {StudioPublicationStatus.options.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
        <input
          aria-label="Filter by batch tag"
          value={batchFilter}
          onChange={(e) => setBatchFilter(e.target.value)}
          placeholder="Filter by batch tag…"
        />
        {canWrite && batchFilter.trim() && (
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() =>
              void runAction(async () => {
                const res = BatchSupersedeStudioPublicationsResult.parse(
                  await actions.execute(
                    "studio.publication.batchSupersede",
                    { batchTag: batchFilter.trim() },
                    crypto.randomUUID(),
                  ),
                );
                onStatusNotice(
                  `Superseded ${res.supersededCount} prepared publication(s); skipped ${res.skippedDispatchedCount} already queued/dispatched.`,
                );
              }, "Batch supersede complete.")
            }
          >
            Batch supersede prepared ({batchFilter.trim()})
          </button>
        )}
      </div>

      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}

      {publications.length === 0 && !busy ? (
        <div className="empty-state">
          <PaperPlaneTilt size={20} aria-hidden="true" />
          <h2>No publications yet</h2>
          <p>
            Open any draft to attach media and prepare an approval-gated
            publication snapshot.
          </p>
        </div>
      ) : (
        <div className="studio-card-grid">
          {publications.map((pub) => {
            const dest = destById.get(pub.destinationId);
            return (
              <article key={pub.id} className="studio-card">
                <div className="studio-card-head">
                  <h3>{pub.payloadSnapshot.title}</h3>
                  <span
                    className={`badge${
                      pub.status === "published" ||
                      pub.status === "dry_run_succeeded"
                        ? " success"
                        : pub.status === "failed" || pub.status === "uncertain"
                          ? " danger"
                          : ""
                    }`}
                  >
                    {pub.status}
                  </span>
                </div>
                <p className="studio-muted">
                  {dest
                    ? `${dest.displayName} (${dest.targetPlatform} • ${dest.dryRunOnly ? "Dry Run" : "LIVE"})`
                    : pub.pinnedExternalChannelId}
                  {pub.batchTag ? ` • batch:${pub.batchTag}` : ""}
                </p>
                {pub.scheduledFor && (
                  <p className="studio-muted">
                    Scheduled: {formatDateTime(pub.scheduledFor)} ({pub.timeZone}
                    )
                  </p>
                )}

                <MediaAssetStrip
                  actions={actions}
                  items={toMediaStripItemsFromSnapshot(
                    pub.payloadSnapshot.assets,
                  )}
                  compact
                />

                {pub.lastErrorSummary && (
                  <p className="notice danger">{pub.lastErrorSummary}</p>
                )}

                <div className="toolbar-actions">
                  {onOpenRecord && (
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => onOpenRecord(pub.id)}
                    >
                      Inspect
                    </button>
                  )}
                  {canPublish && pub.status === "prepared" && (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await actions.execute(
                            "studio.publication.queue",
                            {
                              publicationId: pub.id,
                              expectedVersion: pub.version,
                            },
                            crypto.randomUUID(),
                          );
                        }, `Queued "${pub.payloadSnapshot.title}".`)
                      }
                    >
                      Queue publish
                    </button>
                  )}
                  {canWrite &&
                    (pub.status === "prepared" ||
                      pub.status === "queued" ||
                      pub.status === "scheduled" ||
                      pub.status === "failed") && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={busy}
                        onClick={() =>
                          void runAction(async () => {
                            await actions.execute(
                              "studio.publication.cancel",
                              { id: pub.id, expectedVersion: pub.version },
                              crypto.randomUUID(),
                            );
                          }, `Canceled "${pub.payloadSnapshot.title}".`)
                        }
                      >
                        Cancel
                      </button>
                    )}
                </div>

                {canPublish && pub.status === "uncertain" && (
                  <div className="toolbar-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await actions.execute(
                            "studio.publication.resolveUncertain",
                            {
                              id: pub.id,
                              expectedVersion: pub.version,
                              resolution: "reconcile",
                            },
                            crypto.randomUUID(),
                          );
                        }, "Reconciled uncertain publication.")
                      }
                    >
                      Reconcile
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await actions.execute(
                            "studio.publication.resolveUncertain",
                            {
                              id: pub.id,
                              expectedVersion: pub.version,
                              resolution: "confirm_published",
                            },
                            crypto.randomUUID(),
                          );
                        }, "Confirmed published.")
                      }
                    >
                      Confirm published
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await actions.execute(
                            "studio.publication.resolveUncertain",
                            {
                              id: pub.id,
                              expectedVersion: pub.version,
                              resolution: "confirm_not_published",
                            },
                            crypto.randomUUID(),
                          );
                        }, "Marked not published.")
                      }
                    >
                      Confirm not published
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Owner-managed Publisher Connections & Destination Dry-Run/Live Controls tab.
 */
export function ConnectionsView({
  actions,
  canManage,
  onStatusNotice,
}: {
  actions: ActionClient;
  canManage: boolean;
  onStatusNotice(msg: string): void;
}) {
  const [connections, setConnections] = useState<
    StudioPublisherConnectionRecord[]
  >([]);
  const [destinations, setDestinations] = useState<StudioDestinationRecord[]>(
    [],
  );
  const [provider, setProvider] = useState<"webhook" | "buffer">("webhook");
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rev, setRev] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    void Promise.all([
      actions.execute("studio.connection.list", { limit: 100 }),
      actions.execute("studio.destination.list", { limit: 100 }),
    ])
      .then(([connRes, destRes]) => {
        if (cancelled) return;
        setConnections(ListStudioPublisherConnectionsResult.parse(connRes).rows);
        setDestinations(ListStudioDestinationsResult.parse(destRes).rows);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, rev]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!canManage || busy) return;
    setBusy(true);
    setError("");
    try {
      const credentials =
        provider === "webhook"
          ? { signingSecret: secretValue.trim() }
          : { apiKey: secretValue.trim() };
      const conn = StudioPublisherConnectionRecord.parse(
        await actions.execute(
          "studio.connection.create",
          {
            provider,
            label: label.trim(),
            ...(provider === "webhook" ? { baseUrl: baseUrl.trim() } : {}),
            credentials,
          },
          crypto.randomUUID(),
        ),
      );
      setLabel("");
      setBaseUrl("");
      setSecretValue("");
      onStatusNotice(`Created ${conn.provider} connection "${conn.label}".`);
      setRev((r) => r + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="studio-form-grid">
      {canManage && (
        <form className="studio-card" onSubmit={(e) => void handleCreate(e)}>
          <h3>Connect publisher</h3>
          <div className="studio-form-row">
            <div>
              <label htmlFor="sc-provider">Provider</label>
              <select
                id="sc-provider"
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value as "webhook" | "buffer")
                }
              >
                <option value="webhook">External Webhook Bridge</option>
                <option value="buffer">Buffer (BYOS API Key)</option>
              </select>
            </div>
            <div>
              <label htmlFor="sc-label">Label</label>
              <input
                id="sc-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={
                  provider === "webhook"
                    ? "Local Publisher Bridge"
                    : "Buffer Workspace"
                }
                required
              />
            </div>
          </div>
          {provider === "webhook" && (
            <div>
              <label htmlFor="sc-baseurl">HTTPS endpoint URL</label>
              <input
                id="sc-baseurl"
                type="url"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://publisher.example.com/studio"
                required
              />
            </div>
          )}
          <div>
            <label htmlFor="sc-secret">
              {provider === "webhook"
                ? "HMAC signing secret (sealed at rest)"
                : "Buffer API access token (sealed at rest)"}
            </label>
            <input
              id="sc-secret"
              type="password"
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              required
            />
          </div>
          <div className="toolbar-actions">
            <button type="submit" className="primary" disabled={busy}>
              <PlugsConnected size={14} aria-hidden="true" />
              Save connection
            </button>
          </div>
        </form>
      )}

      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}

      {connections.length === 0 && !busy ? (
        <div className="empty-state">
          <PlugsConnected size={20} aria-hidden="true" />
          <h2>No publisher connections yet</h2>
          <p>
            Workspace owners can connect a signed Webhook Bridge or Buffer
            account. Newly discovered destinations start in safe Dry Run mode.
          </p>
        </div>
      ) : (
        <div className="studio-card-grid">
          {connections.map((conn) => {
            const connDests = destinations.filter(
              (d) => d.connectionId === conn.id,
            );
            return (
              <article key={conn.id} className="studio-card">
                <div className="studio-card-head">
                  <h3>{conn.label}</h3>
                  <span className="badge">{conn.status}</span>
                </div>
                <p className="studio-muted">
                  {conn.provider} • auth gen v{conn.authorizationGeneration}
                  {conn.baseUrl ? ` • ${conn.baseUrl}` : ""}
                </p>
                {canManage && conn.status === "active" && (
                  <div className="toolbar-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError("");
                        try {
                          const res = DiscoverStudioDestinationsResult.parse(
                            await actions.execute(
                              "studio.connection.discoverDestinations",
                              { connectionId: conn.id },
                              crypto.randomUUID(),
                            ),
                          );
                          onStatusNotice(
                            `Discovered ${res.discovered} destination(s) for "${conn.label}".`,
                          );
                          setRev((r) => r + 1);
                        } catch (e) {
                          setError(errorText(e));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Discover destinations
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError("");
                        try {
                          await actions.execute(
                            "studio.connection.disconnect",
                            { id: conn.id, expectedVersion: conn.version },
                            crypto.randomUUID(),
                          );
                          onStatusNotice(`Disconnected "${conn.label}".`);
                          setRev((r) => r + 1);
                        } catch (e) {
                          setError(errorText(e));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Disconnect
                    </button>
                  </div>
                )}

                {connDests.length > 0 && (
                  <div className="studio-dest-list">
                    {connDests.map((dest) => (
                      <div key={dest.id} className="studio-dest-row">
                        <div>
                          <strong>{dest.displayName}</strong>
                          <span className="studio-muted">
                            {" "}
                            ({dest.targetPlatform}
                            {dest.handle ? ` @${dest.handle}` : ""})
                          </span>
                        </div>
                        <div className="toolbar-actions">
                          <span
                            className={`badge${dest.dryRunOnly ? "" : " success"}`}
                          >
                            {dest.dryRunOnly ? "Dry Run" : "LIVE"}
                          </span>
                          {canManage && (
                            <button
                              type="button"
                              className="quiet"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                setError("");
                                try {
                                  await actions.execute(
                                    "studio.destination.update",
                                    {
                                      id: dest.id,
                                      expectedVersion: dest.version,
                                      dryRunOnly: !dest.dryRunOnly,
                                    },
                                    crypto.randomUUID(),
                                  );
                                  onStatusNotice(
                                    dest.dryRunOnly
                                      ? `Promoted "${dest.displayName}" to LIVE publishing.`
                                      : `Switched "${dest.displayName}" back to Dry Run mode.`,
                                  );
                                  setRev((r) => r + 1);
                                } catch (e) {
                                  setError(errorText(e));
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              {dest.dryRunOnly ? "Enable Live" : "Set Dry Run"}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Registered Record View for `{ module: "studio", type: "publication", id }`.
 * Opened directly from Approvals Inbox so approvers watch videos, inspect
 * carousel frames, verify destination/Dry-Run mode, and read exact frozen copy.
 */
export function PublicationRecordView({
  reference,
  actions,
  onUnavailable,
}: RecordPageProps) {
  const [pub, setPub] = useState<StudioPublicationRecord | null>(null);
  const [dest, setDest] = useState<StudioDestinationRecord | null>(null);
  const [error, setError] = useState("");
  const canRead = Boolean(actions?.permissions.includes("studio:read"));

  useEffect(() => {
    if (!actions || !canRead) return;
    let cancelled = false;
    setError("");
    void actions
      .execute("studio.publication.get", { id: reference.id })
      .then(async (res) => {
        if (cancelled) return;
        const parsed = StudioPublicationRecord.parse(res);
        setPub(parsed);
        onUnavailable?.(false);
        const destRes = await actions
          .execute("studio.destination.list", { limit: 100 })
          .catch(() => null);
        if (!cancelled && destRes) {
          const found = ListStudioDestinationsResult.parse(destRes).rows.find(
            (d) => d.id === parsed.destinationId,
          );
          if (found) setDest(found);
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
        Sign in with studio:read to review this publication.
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
  if (!pub) {
    return (
      <p className="module-status" role="status">
        Loading publication review…
      </p>
    );
  }

  return (
    <div className="studio-record">
      <div className="studio-card-head">
        <h2>{pub.payloadSnapshot.title}</h2>
        <div className="toolbar-actions">
          {dest && (
            <span className={`badge${dest.dryRunOnly ? "" : " success"}`}>
              {dest.dryRunOnly ? "DRY RUN ONLY" : "LIVE PUBLISH"}
            </span>
          )}
          <span className="badge">{pub.status}</span>
        </div>
      </div>

      {pub.warnings.length > 0 && (
        <div className="notice" role="status">
          <Warning size={14} aria-hidden="true" /> {pub.warnings.join(" ")}
        </div>
      )}

      <MediaAssetStrip
        actions={actions}
        items={toMediaStripItemsFromSnapshot(pub.payloadSnapshot.assets)}
      />

      <dl className="property-list">
        <dt>Destination</dt>
        <dd>
          {dest
            ? `${dest.displayName} (${dest.targetPlatform} via ${dest.provider})`
            : pub.pinnedExternalChannelId}
        </dd>
        <dt>Schedule</dt>
        <dd>
          {pub.schedulingMode === "publish_now"
            ? "Publish immediately"
            : `${pub.schedulingMode} — ${pub.scheduledFor ? formatDateTime(pub.scheduledFor) : "unscheduled"} (${pub.timeZone})`}
        </dd>
        <dt>Content fingerprint</dt>
        <dd>
          <code>{pub.contentFingerprint}</code>
        </dd>
        {pub.batchTag && (
          <>
            <dt>Batch tag</dt>
            <dd>
              <code>{pub.batchTag}</code>
            </dd>
          </>
        )}
        {pub.externalPostUrl && (
          <>
            <dt>External post</dt>
            <dd>
              <a
                href={pub.externalPostUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {pub.externalPostUrl}
              </a>
            </dd>
          </>
        )}
      </dl>

      <div>
        <strong>Frozen copy snapshot</strong>
        <pre className="studio-preview-pre">{pub.payloadSnapshot.bodyText}</pre>
      </div>

      {pub.receipts.length > 0 && (
        <div>
          <strong>Audit receipts</strong>
          <ul className="studio-receipt-list">
            {pub.receipts.map((r, i) => (
              <li key={i}>
                <Check size={12} aria-hidden="true" />{" "}
                <code>{r.event}</code> ({formatDateTime(r.at)})
                {r.detail ? ` — ${r.detail}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
