import { ArrowDown } from "@phosphor-icons/react/ArrowDown";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Check } from "@phosphor-icons/react/Check";
import { CloudArrowUp } from "@phosphor-icons/react/CloudArrowUp";
import { FilmStrip } from "@phosphor-icons/react/FilmStrip";
import { PaperPlaneTilt } from "@phosphor-icons/react/PaperPlaneTilt";
import { PlugsConnected } from "@phosphor-icons/react/PlugsConnected";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import { useCallback, useEffect, useState } from "react";
import {
  BatchSupersedeStudioPublicationsResult,
  DiscoverStudioDestinationsResult,
  GetStudioAssetPreviewUrlResult,
  ListStudioDestinationsResult,
  ListStudioDraftAssetsResult,
  ListStudioPublicationsResult,
  ListStudioPublisherConnectionsResult,
  PendingApprovalOutcome,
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
  type StudioPlatformOptions,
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

function formatInTimeZone(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
    }).format(new Date(iso));
  } catch {
    return formatDateTime(iso);
  }
}

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function listNonEmptyPlatformOptions(
  opts: StudioPlatformOptions,
): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (opts.bufferSchedulingType) {
    rows.push(["Buffer mode", opts.bufferSchedulingType]);
  }
  if (opts.firstComment) {
    rows.push(["First comment", opts.firstComment]);
  }
  if (opts.instagramCollaborators && opts.instagramCollaborators.length > 0) {
    rows.push(["Instagram collaborators", opts.instagramCollaborators.join(", ")]);
  }
  if (opts.locationId) {
    rows.push(["Location ID", opts.locationId]);
  }
  if (opts.shareToFeed !== undefined) {
    rows.push(["Share to feed", opts.shareToFeed ? "Yes" : "No"]);
  }
  if (opts.youtubePrivacyStatus) {
    rows.push(["YouTube privacy", opts.youtubePrivacyStatus]);
  }
  if (opts.youtubeCategoryId) {
    rows.push(["YouTube category", opts.youtubeCategoryId]);
  }
  if (opts.youtubeMadeForKids !== undefined) {
    rows.push(["Made for kids", opts.youtubeMadeForKids ? "Yes" : "No"]);
  }
  if (opts.youtubeContainsSyntheticMedia !== undefined) {
    rows.push([
      "Synthetic media disclosure",
      opts.youtubeContainsSyntheticMedia ? "Yes" : "No",
    ]);
  }
  if (opts.webhookMeta && Object.keys(opts.webhookMeta).length > 0) {
    rows.push(["Webhook metadata", JSON.stringify(opts.webhookMeta)]);
  }
  return rows;
}

async function computeFileSha256Hex(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface SignedPreviewEntry {
  url: string;
  expiresAtMs: number;
}

/**
 * Shared media carousel/video preview strip used in Draft Editor,
 * Publications Queue, and the Approvals Inbox Publication Record View.
 * Mints ephemeral signed GET URLs on demand, refreshes them before/on expiry,
 * renders media uncropped (object-fit: contain), and never persists URLs.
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
  const [entries, setEntries] = useState<Record<string, SignedPreviewEntry>>(
    {},
  );

  const fetchPreviewUrl = useCallback(
    async (assetId: string): Promise<SignedPreviewEntry | null> => {
      try {
        const res = GetStudioAssetPreviewUrlResult.parse(
          await actions.execute("studio.asset.previewUrl", {
            id: assetId,
            disposition: "inline",
          }),
        );
        if (res.url) {
          const parsedExp = res.expiresAt ? Date.parse(res.expiresAt) : NaN;
          const expiresAtMs = Number.isFinite(parsedExp)
            ? parsedExp
            : Date.now() + 240_000;
          return { url: res.url, expiresAtMs };
        }
      } catch {
        // Asset may be pending/deleted or storage unconfigured.
      }
      return null;
    },
    [actions],
  );

  useEffect(() => {
    let cancelled = false;
    const now = Date.now();
    const staleOrMissing = items.filter((item) => {
      const existing = entries[item.assetId];
      return !existing || now >= existing.expiresAtMs - 15_000;
    });
    if (staleOrMissing.length === 0) return;

    void Promise.all(
      staleOrMissing.map(async (item) => {
        const entry = await fetchPreviewUrl(item.assetId);
        return entry ? ([item.assetId, entry] as const) : null;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, SignedPreviewEntry> = {};
      for (const pair of pairs) {
        if (pair) next[pair[0]] = pair[1];
      }
      if (Object.keys(next).length > 0) {
        setEntries((prev) => ({ ...prev, ...next }));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [items, entries, fetchPreviewUrl]);

  const refreshSingle = useCallback(
    (assetId: string) => {
      void fetchPreviewUrl(assetId).then((entry) => {
        if (entry) {
          setEntries((prev) => ({ ...prev, [assetId]: entry }));
        }
      });
    },
    [fetchPreviewUrl],
  );

  if (items.length === 0) return null;

  return (
    <div
      className={`studio-media-strip${compact ? " compact" : ""}`}
      aria-label="Attached media assets"
    >
      {items.map((item, idx) => {
        const previewUrl = entries[item.assetId]?.url;
        return (
          <figure key={item.id} className="studio-media-tile">
            <div className="studio-media-stage">
              {item.kind === "image" && previewUrl ? (
                <img
                  src={previewUrl}
                  alt={item.altText ?? item.filename}
                  loading="lazy"
                  onError={() => refreshSingle(item.assetId)}
                />
              ) : item.kind === "video" && previewUrl ? (
                <video
                  src={previewUrl}
                  controls
                  preload="metadata"
                  playsInline
                  onError={() => refreshSingle(item.assetId)}
                />
              ) : item.kind === "audio" && previewUrl ? (
                <audio
                  src={previewUrl}
                  controls
                  preload="metadata"
                  onError={() => refreshSingle(item.assetId)}
                />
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
                {item.altText && (
                  <span className="studio-muted" title={item.altText}>
                    Alt: {item.altText}
                  </span>
                )}
                {!compact && previewUrl && (
                  <a
                    href={previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="studio-media-open-link"
                  >
                    Open full size
                  </a>
                )}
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
  isDirty = false,
  storageConfigured,
  canWrite,
  canPublish,
  onStatusNotice,
  onOpenPublications,
}: {
  actions: ActionClient;
  draft: StudioDraftRecord;
  isDirty?: boolean;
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
    if (!destId || isDirty || uploading) return;
    const selectedDest = destinations.find((d) => d.id === destId);
    if (
      andQueue &&
      selectedDest &&
      !selectedDest.dryRunOnly &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Queue LIVE external publication to "${selectedDest.displayName}" (${selectedDest.targetPlatform})?`,
      )
    ) {
      return;
    }

    setPubBusy(true);
    setErr("");
    try {
      const browserTz =
        Intl.DateTimeFormat().resolvedOptions().timeZone || draft.timeZone;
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
            expectedDraftVersion: draft.version,
            destinationId: destId,
            schedulingMode: schedMode,
            scheduledFor,
            timeZone: schedLocal ? browserTz : draft.timeZone,
            batchTag: draft.batchTag,
          },
          crypto.randomUUID(),
        ),
      );
      if (andQueue && canPublish) {
        const queueRes = await actions.execute(
          "studio.publication.queue",
          { publicationId: pub.id, expectedVersion: pub.version },
          crypto.randomUUID(),
        );
        const pending = PendingApprovalOutcome.safeParse(queueRes);
        if (pending.success) {
          onStatusNotice(
            "Prepared snapshot and submitted for approval in Approvals Inbox.",
          );
        } else {
          onStatusNotice("Prepared and queued publication.");
        }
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
          {isDirty && (
            <p className="notice" role="status">
              Save your draft edits before preparing or queueing a publication
              snapshot.
            </p>
          )}
          <div className="studio-form-row">
            <div>
              <label htmlFor="sd-pub-dest">Destination</label>
              <select
                id="sd-pub-dest"
                value={destId}
                onChange={(e) => setDestId(e.target.value)}
                disabled={pubBusy || isDirty}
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
                disabled={pubBusy || isDirty}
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
                <label htmlFor="sd-pub-when">Publish at (browser time)</label>
                <input
                  id="sd-pub-when"
                  type="datetime-local"
                  value={schedLocal}
                  onChange={(e) => setSchedLocal(e.target.value)}
                  disabled={pubBusy || isDirty}
                />
              </div>
            )}
          </div>
          <div className="toolbar-actions">
            <button
              type="button"
              className="quiet"
              disabled={pubBusy || uploading || isDirty || !destId}
              onClick={() => void handlePrepare(false)}
            >
              <CloudArrowUp size={14} aria-hidden="true" />
              Prepare snapshot
            </button>
            {canPublish && (
              <button
                type="button"
                className="primary"
                disabled={pubBusy || uploading || isDirty || !destId}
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
 * MediaAssetStrip, supports pagination, Batch Supersede, Queue, Cancel, and Uncertain resolution.
 */
export function PublicationsView({
  actions,
  canWrite,
  canPublish,
  refreshKey = 0,
  onOpenRecord,
  onStatusNotice,
}: {
  actions: ActionClient;
  canWrite: boolean;
  canPublish: boolean;
  refreshKey?: number;
  onOpenRecord?(id: string): void;
  onStatusNotice(msg: string): void;
}) {
  const [publications, setPublications] = useState<StudioPublicationRecord[]>(
    [],
  );
  const [nextAfter, setNextAfter] = useState<string | null>(null);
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
        const parsedPubs = ListStudioPublicationsResult.parse(pubRes);
        setPublications(parsedPubs.rows);
        setNextAfter(parsedPubs.nextAfter);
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
  }, [actions, statusFilter, batchFilter, rev, refreshKey]);

  const destById = new Map(destinations.map((d) => [d.id, d]));

  async function loadMore() {
    if (!nextAfter || busy) return;
    setBusy(true);
    setError("");
    try {
      const parsedPubs = ListStudioPublicationsResult.parse(
        await actions.execute("studio.publication.list", {
          ...(statusFilter !== "all" ? { status: statusFilter } : {}),
          ...(batchFilter.trim() ? { batchTag: batchFilter.trim() } : {}),
          after: nextAfter,
          limit: 100,
        }),
      );
      setPublications((prev) => [...prev, ...parsedPubs.rows]);
      setNextAfter(parsedPubs.nextAfter);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function runAction(fn: () => Promise<string | void>, defaultNotice: string) {
    setError("");
    setBusy(true);
    try {
      const notice = await fn();
      onStatusNotice(notice ?? defaultNotice);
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
                return `Superseded ${res.supersededCount} prepared publication(s); skipped ${res.skippedDispatchedCount} already queued/dispatched.`;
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
        <>
          <div className="studio-card-grid">
            {publications.map((pub) => {
              const dest = destById.get(pub.destinationId);
              const isLive = !pub.payloadSnapshot.dryRunOnly;
              return (
                <article key={pub.id} className="studio-card">
                  <div className="studio-card-head">
                    <h3>{pub.payloadSnapshot.title}</h3>
                    <span
                      className={`badge${
                        pub.status === "published" ||
                        pub.status === "scheduled_in_provider" ||
                        pub.status === "dry_run_succeeded"
                          ? " success"
                          : pub.status === "failed" ||
                              pub.status === "uncertain"
                            ? " danger"
                            : ""
                      }`}
                    >
                      {pub.status}
                    </span>
                  </div>
                  <p className="studio-muted">
                    {dest
                      ? `${dest.displayName} (${dest.targetPlatform} • ${isLive ? "LIVE" : "Dry Run"})`
                      : pub.pinnedExternalChannelId}
                    {pub.batchTag ? ` • batch:${pub.batchTag}` : ""}
                  </p>
                  {pub.scheduledFor && (
                    <p className="studio-muted">
                      Scheduled: {formatInTimeZone(pub.scheduledFor, pub.timeZone)}{" "}
                      ({pub.timeZone})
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
                        onClick={() => {
                          if (
                            isLive &&
                            typeof window !== "undefined" &&
                            !window.confirm(
                              `Queue LIVE external publication "${pub.payloadSnapshot.title}"?`,
                            )
                          ) {
                            return;
                          }
                          void runAction(async () => {
                            const res = await actions.execute(
                              "studio.publication.queue",
                              {
                                publicationId: pub.id,
                                expectedVersion: pub.version,
                              },
                              crypto.randomUUID(),
                            );
                            if (PendingApprovalOutcome.safeParse(res).success) {
                              return `Submitted "${pub.payloadSnapshot.title}" for approval in Approvals Inbox.`;
                            }
                            return `Queued "${pub.payloadSnapshot.title}".`;
                          }, `Queued "${pub.payloadSnapshot.title}".`);
                        }}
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
                        onClick={() => {
                          if (
                            typeof window !== "undefined" &&
                            !window.confirm(
                              "Confirm that this post did NOT publish externally? Only do this after verifying on the destination platform to avoid duplicate posts.",
                            )
                          ) {
                            return;
                          }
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
                          }, "Marked not published.");
                        }}
                      >
                        Confirm not published
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          {nextAfter && (
            <div className="toolbar-actions">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => void loadMore()}
              >
                Load more publications
              </button>
            </div>
          )}
        </>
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
  refreshKey = 0,
  onStatusNotice,
}: {
  actions: ActionClient;
  canManage: boolean;
  refreshKey?: number;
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
  }, [actions, rev, refreshKey]);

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
                ? "HMAC signing secret (required, sealed at rest)"
                : "Buffer API access token (required, sealed at rest)"}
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
                        if (
                          typeof window !== "undefined" &&
                          !window.confirm(
                            `Disconnect "${conn.label}"? All its destinations will be disabled and pending publications blocked.`,
                          )
                        ) {
                          return;
                        }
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
                                if (
                                  dest.dryRunOnly &&
                                  typeof window !== "undefined" &&
                                  !window.confirm(
                                    `Enable LIVE publishing on "${dest.displayName}" (${dest.targetPlatform})? Newly prepared and approved publications will post externally.`,
                                  )
                                ) {
                                  return;
                                }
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
 * uncropped carousel frames, verify destination/Dry-Run mode, and read EVERY
 * frozen outbound field before approving.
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
    setPub(null);
    setDest(null);
    setError("");
    void actions
      .execute("studio.publication.get", { id: reference.id })
      .then(async (res) => {
        if (cancelled) return;
        const parsed = StudioPublicationRecord.parse(res);
        setPub(parsed);
        onUnavailable?.(false);
        const destRes = await actions
          .execute("studio.destination.get", { id: parsed.destinationId })
          .catch(() => null);
        if (!cancelled && destRes) {
          setDest(StudioDestinationRecord.parse(destRes));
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

  const snapshot = pub.payloadSnapshot;
  const platformOptionRows = listNonEmptyPlatformOptions(
    snapshot.platformOptions,
  );
  const dryRunDrift = Boolean(snapshot.dryRunOnly && dest && !dest.dryRunOnly);

  return (
    <div className="studio-record">
      <div className="studio-card-head">
        <h2>{snapshot.title}</h2>
        <div className="toolbar-actions">
          <span
            className={`badge${snapshot.dryRunOnly ? "" : " success"}`}
          >
            {snapshot.dryRunOnly ? "DRY RUN ONLY" : "LIVE PUBLISH"}
          </span>
          <span className="badge">{pub.status}</span>
        </div>
      </div>

      {dryRunDrift && (
        <div className="notice danger" role="alert">
          <Warning size={14} aria-hidden="true" /> This snapshot was prepared
          for Dry Run, but the destination is now LIVE. Dispatch is blocked;
          prepare a fresh live publication instead.
        </div>
      )}

      {pub.warnings.length > 0 && (
        <div className="notice" role="status">
          <Warning size={14} aria-hidden="true" /> {pub.warnings.join(" ")}
        </div>
      )}

      <MediaAssetStrip
        actions={actions}
        items={toMediaStripItemsFromSnapshot(snapshot.assets)}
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
            : `${pub.schedulingMode} — ${pub.scheduledFor ? formatInTimeZone(pub.scheduledFor, pub.timeZone) : "unscheduled"} (${pub.timeZone})`}
        </dd>
        <dt>Content fingerprint</dt>
        <dd>
          <code>{pub.contentFingerprint}</code>
        </dd>
        {snapshot.utmUrl && (
          <>
            <dt>UTM URL</dt>
            <dd>
              <code>{snapshot.utmUrl}</code>
            </dd>
          </>
        )}
        {snapshot.bodyJson.hook && (
          <>
            <dt>Hook</dt>
            <dd>{snapshot.bodyJson.hook}</dd>
          </>
        )}
        {snapshot.bodyJson.cta && (
          <>
            <dt>Call to action</dt>
            <dd>{snapshot.bodyJson.cta}</dd>
          </>
        )}
        {snapshot.bodyJson.hashtags.length > 0 && (
          <>
            <dt>Hashtags</dt>
            <dd>{snapshot.bodyJson.hashtags.join(" ")}</dd>
          </>
        )}
        {platformOptionRows.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
        {pub.batchTag && (
          <>
            <dt>Batch tag</dt>
            <dd>
              <code>{pub.batchTag}</code>
            </dd>
          </>
        )}
        {isSafeHttpsUrl(pub.externalPostUrl) && (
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

      {snapshot.bodyJson.sections.length > 0 && (
        <div>
          <strong>Structured sections ({snapshot.bodyJson.sections.length})</strong>
          <div className="studio-thread-list">
            {snapshot.bodyJson.sections.map((section, idx) => (
              <pre key={idx} className="studio-preview-pre">
                {section}
              </pre>
            ))}
          </div>
        </div>
      )}

      <div>
        <strong>Frozen copy snapshot</strong>
        <pre className="studio-preview-pre">{snapshot.bodyText}</pre>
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
