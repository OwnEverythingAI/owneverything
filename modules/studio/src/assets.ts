import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  AttachStudioDraftAsset,
  CompleteStudioAssetUpload,
  DeleteStudioAsset,
  DeleteStudioAssetResult,
  DetachStudioDraftAsset,
  DetachStudioDraftAssetResult,
  GetStudioAsset,
  GetStudioAssetPreviewUrl,
  GetStudioAssetPreviewUrlResult,
  ListStudioAssets,
  ListStudioAssetsResult,
  ListStudioDraftAssets,
  ListStudioDraftAssetsResult,
  ObjectStoragePort,
  ReorderStudioDraftAssets,
  RequestStudioAssetUpload,
  RequestStudioAssetUploadResult,
  StudioAssetRecord,
  StudioDraftAssetRecord,
  type StudioPublicationStatus,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  requireManagedAgent,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
  type PortRegistry,
  type PrepareOutsideTxContext,
} from "@owneverything/core";
import {
  isCompatibleSniffedMime,
  lookupAllowedMime,
  verifyMediaStream,
} from "./media-verify.ts";
import {
  studioAssets,
  studioDraftAssets,
  studioDrafts,
  studioPublicationAssets,
  studioPublications,
} from "./schema.ts";
import {
  requireStudioReader,
  requireStudioWriter,
  toStudioAssetRecord,
  toStudioDraftAssetRecord,
} from "./shared.ts";

const UPLOAD_EXPIRY_SECONDS = 15 * 60;
const PREVIEW_EXPIRY_SECONDS = 15 * 60;
const MAX_PENDING_UPLOADS_PER_ORG = 25;
const DEFAULT_MAX_WORKSPACE_STORAGE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

export const ACTIVE_PUBLICATION_STATUSES: readonly StudioPublicationStatus[] = [
  "prepared",
  "pending_approval",
  "queued",
  "scheduled",
  "scheduled_in_provider",
  "dispatching",
  "processing",
  "requires_user_action",
  "uncertain",
];

function sanitizeDispositionFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\x00-\x1f\x7f"\\/;]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned || "asset";
}

function sha256HexToBase64(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64");
}

async function assertPrepareWriterEligible(
  prepCtx: PrepareOutsideTxContext,
): Promise<void> {
  if (prepCtx.actor.kind === "service") return;
  if (prepCtx.actor.kind === "user") {
    const role = await workspaceRole(
      prepCtx.db,
      prepCtx.organizationId,
      prepCtx.actor.id,
    );
    if (!role || role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    return;
  }
  if (prepCtx.actor.kind === "agent") {
    const fakeCtx = {
      tx: prepCtx.db,
      organizationId: prepCtx.organizationId,
      actor: prepCtx.actor,
      permissions: [],
    } as unknown as ActionContext;
    if (await isManagedAgent(fakeCtx)) {
      const identity = await requireManagedAgent(fakeCtx);
      if (identity.role === "viewer") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agent responsible member cannot be a viewer for writes",
        );
      }
    }
    return;
  }
  throw new ActionError("FORBIDDEN", "Unsupported actor kind");
}

interface PreparedCompleteUpload {
  readonly assetId: string;
  readonly stagingKey: string;
  readonly finalKey: string;
  readonly storageVersionId: string | null;
  readonly etag: string | null;
  readonly byteSize: number;
  readonly sniffedWidth: number | null;
  readonly sniffedHeight: number | null;
  readonly promotedNow: boolean;
}

export function registerStudioAssetActions(params: {
  actions: ActionRegistry;
  bus: EventBus;
  ports: PortRegistry;
  maxWorkspaceStorageBytes?: number | undefined;
}): void {
  const { actions, bus, ports } = params;
  const maxWorkspaceStorageBytes =
    params.maxWorkspaceStorageBytes ?? DEFAULT_MAX_WORKSPACE_STORAGE_BYTES;

  function requireStorage() {
    const storage = ports.get(ObjectStoragePort);
    if (!storage) {
      throw new ActionError(
        "INVALID_INPUT",
        "Object storage is not configured for this workspace",
      );
    }
    return storage;
  }

  actions.register("studio", {
    name: "studio.asset.requestUpload",
    description:
      "Reserve a staged media upload and mint a short-lived presigned PUT URL (stripped from receipts).",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    secretResultFields: ["uploadUrl", "uploadHeaders"],
    input: RequestStudioAssetUpload,
    output: RequestStudioAssetUploadResult,
    touches: (_input, output) => [
      { module: "studio", type: "asset", id: output.asset.id },
    ],
    authorize: requireStudioWriter,
    validate: (input) => {
      const spec = lookupAllowedMime(input.mimeType);
      if (!spec) {
        throw new ActionError(
          "INVALID_INPUT",
          `Unsupported Studio media MIME type: ${input.mimeType}`,
        );
      }
      if (input.kind && input.kind !== spec.kind) {
        throw new ActionError(
          "INVALID_INPUT",
          `Asset kind "${input.kind}" does not match MIME type "${spec.canonicalMime}"`,
        );
      }
      if (input.byteSize > spec.maxBytes) {
        throw new ActionError(
          "INVALID_INPUT",
          `File size exceeds ${Math.round(spec.maxBytes / (1024 * 1024))} MiB limit for ${spec.canonicalMime}`,
        );
      }
    },
    handler: async (input, ctx) => {
      const storage = requireStorage();
      const spec = lookupAllowedMime(input.mimeType)!;
      const now = new Date();

      // Serialize per-organization quota & pending-upload concurrency reservations.
      if (typeof (ctx.tx as { execute?: unknown }).execute === "function") {
        await ctx.tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`studio-assets:${ctx.organizationId}`}, 0))`,
        );
      }

      const [pendingAgg] = await ctx.tx
        .select({
          count: sql<number>`count(*)::int`,
        })
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.status, "pending"),
            or(isNull(studioAssets.expiresAt), gt(studioAssets.expiresAt, now)),
          ),
        );
      if (Number(pendingAgg?.count ?? 0) >= MAX_PENDING_UPLOADS_PER_ORG) {
        throw new ActionError(
          "CONFLICT",
          "Too many concurrent pending Studio uploads; complete or expire existing uploads first",
        );
      }

      const [usageAgg] = await ctx.tx
        .select({
          totalBytes: sql<number>`coalesce(sum(${studioAssets.byteSize}), 0)::double precision`,
        })
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            ne(studioAssets.status, "deleted"),
          ),
        );
      if (
        Number(usageAgg?.totalBytes ?? 0) + input.byteSize >
        maxWorkspaceStorageBytes
      ) {
        throw new ActionError(
          "CONFLICT",
          "Workspace Studio media storage quota exceeded",
        );
      }

      const assetId = randomUUID();
      const uploadId = randomUUID();
      // Opaque ADR 0102 staging key (never leaks organizationId in signed URLs).
      const stagingKey = `uploads/${uploadId}`;
      const expiresAt = new Date(now.getTime() + UPLOAD_EXPIRY_SECONDS * 1000);

      const presigned = await storage.createPresignedPut({
        key: stagingKey,
        contentType: spec.canonicalMime,
        contentLength: input.byteSize,
        sha256Base64: sha256HexToBase64(input.sha256),
        expiresInSeconds: UPLOAD_EXPIRY_SECONDS,
        ifNoneMatch: "*",
      });

      const [row] = await ctx.tx
        .insert(studioAssets)
        .values({
          organizationId: ctx.organizationId,
          id: assetId,
          kind: spec.kind,
          filename: input.filename,
          mimeType: spec.canonicalMime,
          byteSize: input.byteSize,
          sha256: input.sha256,
          storageKey: stagingKey,
          storageVersionId: null,
          etag: null,
          width: null,
          height: null,
          durationMs: null,
          codecSummary: null,
          status: "pending",
          expiresAt,
          version: 1,
          createdBy: ctx.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const asset = toStudioAssetRecord(row!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.asset.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: asset.id,
          occurredAt: now.toISOString(),
          payload: {
            id: asset.id,
            kind: asset.kind,
            status: asset.status,
            version: asset.version,
          },
        },
        { tx: ctx.tx },
      );

      return {
        asset,
        uploadUrl: presigned.url,
        uploadMethod: presigned.method,
        uploadHeaders: { ...presigned.headers },
        expiresAt: presigned.expiresAt,
      };
    },
  });

  actions.register("studio", {
    name: "studio.asset.complete",
    description:
      "Verify staged object magic bytes and SHA-256 outside the DB transaction, then promote it to an immutable finalized Studio asset.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: CompleteStudioAssetUpload,
    output: StudioAssetRecord,
    touches: (_input, output) => [
      { module: "studio", type: "asset", id: output.id },
    ],
    authorize: requireStudioWriter,
    prepareOutsideTx: async (input, prepCtx): Promise<PreparedCompleteUpload> => {
      await assertPrepareWriterEligible(prepCtx);
      const storage = requireStorage();

      const [row] = await prepCtx.db
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, prepCtx.organizationId),
            eq(studioAssets.id, input.assetId),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Studio asset not found");
      }
      if (row.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio asset changed; reload before completing upload",
        );
      }
      if (row.status !== "pending") {
        throw new ActionError(
          "CONFLICT",
          `Studio asset is already ${row.status}`,
        );
      }
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
        throw new ActionError(
          "CONFLICT",
          "Pending Studio upload expired; request a fresh upload URL",
        );
      }

      const spec = lookupAllowedMime(row.mimeType);
      if (!spec) {
        throw new ActionError("INVALID_INPUT", "Unsupported asset MIME type");
      }

      const head = await storage.headObject({ key: row.storageKey });
      if (!head.exists) {
        throw new ActionError(
          "CONFLICT",
          "Staged upload bytes were not found in object storage",
        );
      }
      if (head.byteSize !== null && head.byteSize !== Number(row.byteSize)) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
        throw new ActionError(
          "INVALID_INPUT",
          "Uploaded object size does not match declared byteSize",
        );
      }

      const readRes = await storage.openReadStream({ key: row.storageKey });
      let verified;
      try {
        verified = await verifyMediaStream(
          readRes.stream,
          row.mimeType,
          spec.maxBytes,
        );
      } catch (err) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Failed to verify uploaded media",
        );
      }

      if (verified.byteSize !== Number(row.byteSize)) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
        throw new ActionError(
          "INVALID_INPUT",
          "Uploaded byte count does not match declared byteSize",
        );
      }
      if (verified.sha256Hex !== row.sha256) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
        throw new ActionError(
          "INVALID_INPUT",
          "Uploaded SHA-256 digest does not match declared sha256",
        );
      }
      if (!isCompatibleSniffedMime(row.mimeType, verified.detectedMime)) {
        await storage.deleteObject({ key: row.storageKey }).catch(() => {});
        throw new ActionError(
          "INVALID_INPUT",
          `Uploaded file bytes do not match declared MIME type "${row.mimeType}"`,
        );
      }

      // Deterministic opaque ADR 0102 final key; retain staging until DB commit!
      const finalKey = `assets/${row.id}/v${row.version}`;
      const existingFinal = await storage.headObject({ key: finalKey });
      if (
        existingFinal.exists &&
        existingFinal.byteSize === Number(row.byteSize)
      ) {
        return {
          assetId: row.id,
          stagingKey: row.storageKey,
          finalKey,
          storageVersionId: existingFinal.versionId,
          etag: existingFinal.etag,
          byteSize: existingFinal.byteSize,
          sniffedWidth: verified.width,
          sniffedHeight: verified.height,
          promotedNow: false,
        };
      }

      const finalized = await storage.finalizeUpload({
        stagingKey: row.storageKey,
        finalKey,
        contentType: row.mimeType,
        expectedSha256Hex: row.sha256,
        expectedByteSize: Number(row.byteSize),
        expectedSourceEtag: readRes.etag ?? head.etag,
        deleteStaging: false,
      });

      return {
        assetId: row.id,
        stagingKey: row.storageKey,
        finalKey: finalized.storageKey,
        storageVersionId: finalized.storageVersionId,
        etag: finalized.etag,
        byteSize: finalized.byteSize,
        sniffedWidth: verified.width,
        sniffedHeight: verified.height,
        promotedNow: true,
      };
    },
    handler: async (input, ctx) => {
      const storage = requireStorage();
      const prep = ctx.prepared as PreparedCompleteUpload | undefined;
      if (!prep || prep.assetId !== input.assetId) {
        throw new ActionError(
          "CONFLICT",
          "Upload verification preparation missing",
        );
      }

      // Clean up promoted copy on any transaction abort/rollback (staging remains intact!).
      if (prep.promotedNow && ctx.onAbort) {
        ctx.onAbort(async () => {
          await storage
            .deleteObject({
              key: prep.finalKey,
              versionId: prep.storageVersionId,
            })
            .catch(() => {});
        });
      }

      const [current] = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, input.assetId),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio asset not found");
      }
      if (
        current.version !== input.expectedVersion ||
        current.status !== "pending"
      ) {
        throw new ActionError(
          "CONFLICT",
          "Studio asset changed while finalizing upload",
        );
      }

      const now = new Date();
      // Always prefer server-sniffed dimensions over untrusted caller-supplied values.
      const resolvedWidth =
        prep.sniffedWidth ??
        (input.width !== undefined ? input.width : current.width);
      const resolvedHeight =
        prep.sniffedHeight ??
        (input.height !== undefined ? input.height : current.height);

      const [updated] = await ctx.tx
        .update(studioAssets)
        .set({
          storageKey: prep.finalKey,
          storageVersionId: prep.storageVersionId,
          etag: prep.etag,
          byteSize: prep.byteSize,
          width: resolvedWidth,
          height: resolvedHeight,
          durationMs:
            input.durationMs !== undefined
              ? input.durationMs
              : current.durationMs,
          codecSummary:
            input.codecSummary !== undefined
              ? input.codecSummary
              : current.codecSummary,
          status: "ready",
          expiresAt: null,
          version: current.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, current.id),
            eq(studioAssets.version, input.expectedVersion),
          ),
        )
        .returning();

      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio asset changed while finalizing upload",
        );
      }

      // Delete staging strictly AFTER transaction commits!
      if (ctx.onCommit) {
        const stagingKey = prep.stagingKey;
        ctx.onCommit(async () => {
          await storage.deleteObject({ key: stagingKey }).catch(() => {});
        });
      }

      const record = toStudioAssetRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.asset.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            kind: record.kind,
            status: record.status,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.asset.get",
    description: "Get a Studio media asset metadata record by ID.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: GetStudioAsset,
    output: StudioAssetRecord,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, input.id),
          ),
        )
        .limit(1);
      if (!row || row.status === "deleted") {
        throw new ActionError("NOT_FOUND", "Studio asset not found");
      }
      return toStudioAssetRecord(row);
    },
  });

  actions.register("studio", {
    name: "studio.asset.list",
    description: "List Studio media assets in ID order.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: ListStudioAssets,
    output: ListStudioAssetsResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            input.kind ? eq(studioAssets.kind, input.kind) : undefined,
            input.status
              ? eq(studioAssets.status, input.status)
              : ne(studioAssets.status, "deleted"),
            input.after ? gt(studioAssets.id, input.after) : undefined,
          ),
        )
        .orderBy(asc(studioAssets.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(toStudioAssetRecord),
        nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });

  actions.register("studio", {
    name: "studio.asset.previewUrl",
    description:
      "Mint an ephemeral signed GET URL for browser preview or download (stripped from receipts).",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    secretResultFields: ["url"],
    input: GetStudioAssetPreviewUrl,
    output: GetStudioAssetPreviewUrlResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const storage = requireStorage();
      const [row] = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, input.id),
          ),
        )
        .limit(1);
      if (!row || row.status !== "ready") {
        throw new ActionError("NOT_FOUND", "Ready Studio asset not found");
      }
      const safeName = sanitizeDispositionFilename(row.filename);
      const signed = await storage.createPresignedGet({
        key: row.storageKey,
        versionId: row.storageVersionId,
        expiresInSeconds: PREVIEW_EXPIRY_SECONDS,
        responseContentType: row.mimeType,
        responseContentDisposition: `${input.disposition}; filename="${safeName}"`,
      });
      return {
        id: row.id,
        url: signed.url,
        mimeType: row.mimeType,
        filename: row.filename,
        expiresAt: signed.expiresAt,
      };
    },
  });

  actions.register("studio", {
    name: "studio.asset.delete",
    description:
      "Delete a Studio media asset (fails closed if referenced by any active, queued, scheduled, or uncertain publication).",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: DeleteStudioAsset,
    output: DeleteStudioAssetResult,
    touches: (input) => [{ module: "studio", type: "asset", id: input.id }],
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, input.id),
          ),
        )
        .for("update");
      if (!current || current.status === "deleted") {
        throw new ActionError("NOT_FOUND", "Studio asset not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio asset changed; reload before deleting",
        );
      }

      // Fail closed if referenced by any non-terminal publication.
      const blockingPubs = await ctx.tx
        .select({ publicationId: studioPublications.id })
        .from(studioPublicationAssets)
        .innerJoin(
          studioPublications,
          and(
            eq(
              studioPublications.organizationId,
              studioPublicationAssets.organizationId,
            ),
            eq(studioPublications.id, studioPublicationAssets.publicationId),
          ),
        )
        .where(
          and(
            eq(studioPublicationAssets.organizationId, ctx.organizationId),
            eq(studioPublicationAssets.assetId, current.id),
            inArray(studioPublications.status, [...ACTIVE_PUBLICATION_STATUSES]),
          ),
        )
        .limit(1);
      if (blockingPubs.length > 0) {
        throw new ActionError(
          "CONFLICT",
          "Cannot delete Studio asset while it is referenced by an active or queued publication",
        );
      }

      await ctx.tx
        .delete(studioDraftAssets)
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.assetId, current.id),
          ),
        );

      const now = new Date();
      const [updated] = await ctx.tx
        .update(studioAssets)
        .set({
          status: "deleted",
          version: current.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, current.id),
            eq(studioAssets.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio asset changed; reload before deleting",
        );
      }

      const storage = ports.get(ObjectStoragePort);
      if (storage && ctx.onCommit) {
        const key = current.storageKey;
        const versionId = current.storageVersionId;
        ctx.onCommit(async () => {
          await storage.deleteObject({ key, versionId }).catch(() => {});
        });
      }

      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.asset.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: updated.id,
          occurredAt: now.toISOString(),
          payload: {
            id: updated.id,
            kind: updated.kind,
            status: "deleted",
            version: updated.version,
          },
        },
        { tx: ctx.tx },
      );

      return { id: current.id, deleted: true as const };
    },
  });

  // -------------------------------------------------------------------------
  // Draft ↔ Asset Attachments
  // -------------------------------------------------------------------------

  actions.register("studio", {
    name: "studio.draft.asset.attach",
    description:
      "Attach a finalized Studio media asset to a draft with a role and sort order.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: AttachStudioDraftAsset,
    output: StudioDraftAssetRecord,
    touches: (input) => [
      { module: "studio", type: "draft", id: input.draftId },
      { module: "studio", type: "asset", id: input.assetId },
    ],
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      const [draft] = await ctx.tx
        .select({ id: studioDrafts.id })
        .from(studioDrafts)
        .where(
          and(
            eq(studioDrafts.organizationId, ctx.organizationId),
            eq(studioDrafts.id, input.draftId),
          ),
        )
        .for("share");
      if (!draft) {
        throw new ActionError("NOT_FOUND", "Studio draft not found");
      }

      // Lock asset FOR SHARE to prevent racing with concurrent studio.asset.delete.
      const [asset] = await ctx.tx
        .select()
        .from(studioAssets)
        .where(
          and(
            eq(studioAssets.organizationId, ctx.organizationId),
            eq(studioAssets.id, input.assetId),
          ),
        )
        .for("share");
      if (!asset || asset.status !== "ready") {
        throw new ActionError(
          "CONFLICT",
          "Only finalized ready Studio assets in this workspace can be attached to a draft",
        );
      }

      const existing = await ctx.tx
        .select()
        .from(studioDraftAssets)
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.draftId, input.draftId),
            eq(studioDraftAssets.assetId, input.assetId),
            eq(studioDraftAssets.role, input.role),
          ),
        )
        .limit(1);

      if (existing[0]) {
        const [updated] = await ctx.tx
          .update(studioDraftAssets)
          .set({
            ...(input.sortOrder !== undefined
              ? { sortOrder: input.sortOrder }
              : {}),
            ...(input.altText !== undefined ? { altText: input.altText } : {}),
          })
          .where(
            and(
              eq(studioDraftAssets.organizationId, ctx.organizationId),
              eq(studioDraftAssets.id, existing[0].id),
            ),
          )
          .returning();
        return toStudioDraftAssetRecord(updated!, asset);
      }

      let sortOrder = input.sortOrder;
      if (sortOrder === undefined) {
        const [maxRow] = await ctx.tx
          .select({
            maxOrder: sql<number>`coalesce(max(${studioDraftAssets.sortOrder}), -1)::int`,
          })
          .from(studioDraftAssets)
          .where(
            and(
              eq(studioDraftAssets.organizationId, ctx.organizationId),
              eq(studioDraftAssets.draftId, input.draftId),
            ),
          );
        sortOrder = Number(maxRow?.maxOrder ?? -1) + 1;
      }

      const id = randomUUID();
      const [inserted] = await ctx.tx
        .insert(studioDraftAssets)
        .values({
          organizationId: ctx.organizationId,
          id,
          draftId: input.draftId,
          assetId: input.assetId,
          role: input.role,
          sortOrder,
          altText: input.altText ?? null,
        })
        .returning();
      return toStudioDraftAssetRecord(inserted!, asset);
    },
  });

  actions.register("studio", {
    name: "studio.draft.asset.detach",
    description: "Detach a media asset from a Studio draft.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: DetachStudioDraftAsset,
    output: DetachStudioDraftAssetResult,
    touches: (input) => [
      { module: "studio", type: "draft", id: input.draftId },
      { module: "studio", type: "asset", id: input.assetId },
    ],
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      const deleted = await ctx.tx
        .delete(studioDraftAssets)
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.draftId, input.draftId),
            eq(studioDraftAssets.assetId, input.assetId),
            input.role ? eq(studioDraftAssets.role, input.role) : undefined,
          ),
        )
        .returning({ id: studioDraftAssets.id });
      return {
        draftId: input.draftId,
        assetId: input.assetId,
        detached: deleted.length > 0,
      };
    },
  });

  actions.register("studio", {
    name: "studio.draft.asset.reorder",
    description:
      "Reorder or update roles/alt text of assets attached to a draft.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: ReorderStudioDraftAssets,
    output: ListStudioDraftAssetsResult,
    touches: (input) => [{ module: "studio", type: "draft", id: input.draftId }],
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      for (const item of input.items) {
        await ctx.tx
          .update(studioDraftAssets)
          .set({
            sortOrder: item.sortOrder,
            ...(item.role !== undefined ? { role: item.role } : {}),
            ...(item.altText !== undefined ? { altText: item.altText } : {}),
          })
          .where(
            and(
              eq(studioDraftAssets.organizationId, ctx.organizationId),
              eq(studioDraftAssets.draftId, input.draftId),
              eq(studioDraftAssets.id, item.id),
            ),
          );
      }

      const rows = await ctx.tx
        .select({
          link: studioDraftAssets,
          asset: studioAssets,
        })
        .from(studioDraftAssets)
        .innerJoin(
          studioAssets,
          and(
            eq(studioAssets.organizationId, studioDraftAssets.organizationId),
            eq(studioAssets.id, studioDraftAssets.assetId),
          ),
        )
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.draftId, input.draftId),
          ),
        )
        .orderBy(asc(studioDraftAssets.sortOrder), asc(studioDraftAssets.createdAt));

      return {
        rows: rows.map((r) => toStudioDraftAssetRecord(r.link, r.asset)),
      };
    },
  });

  actions.register("studio", {
    name: "studio.draft.asset.list",
    description:
      "List media assets attached to a Studio draft in display order.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: ListStudioDraftAssets,
    output: ListStudioDraftAssetsResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select({
          link: studioDraftAssets,
          asset: studioAssets,
        })
        .from(studioDraftAssets)
        .innerJoin(
          studioAssets,
          and(
            eq(studioAssets.organizationId, studioDraftAssets.organizationId),
            eq(studioAssets.id, studioDraftAssets.assetId),
          ),
        )
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.draftId, input.draftId),
            ne(studioAssets.status, "deleted"),
          ),
        )
        .orderBy(asc(studioDraftAssets.sortOrder), asc(studioDraftAssets.createdAt));

      return {
        rows: rows.map((r) => toStudioDraftAssetRecord(r.link, r.asset)),
      };
    },
  });
}
