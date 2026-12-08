import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ExternalAppCatalogState,
  ExternalAppHttpUrl,
  ExternalAppPort,
  ExternalAppSlug,
  resolveExternalAppBaseUrl,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
  type ExternalAppManifest,
} from "@owneverything/contracts";
import {
  APP_MANAGE,
  ActionError,
  fetchValidatedTarget,
  scrubSecrets,
  validateOutboundTarget,
  validateOutboundUrl,
  workspaceRole,
  type OutboundUrlOptions,
} from "@owneverything/core";
import { AccessError } from "@owneverything/core/auth";
import { actionErrorResponse, readJson } from "./http.ts";
import {
  diffExternalAppManifests,
  loadCatalogPackManifest,
  loadIntegrationCatalog,
} from "./integration-catalog.ts";
import type { Workspace } from "./workspace.ts";

const MAX_MANIFEST_BYTES = 64 * 1024;

const ExternalAppRouteInput = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("fetchManifest"),
    url: ExternalAppHttpUrl,
  }),
  z.strictObject({
    op: z.literal("inspectManifest"),
    manifest: z.unknown(),
  }),
  z.strictObject({
    op: z.literal("testHealth"),
    id: z.uuid(),
  }),
  z.strictObject({
    op: z.literal("listCatalog"),
  }),
  z.strictObject({
    op: z.literal("inspectCatalogEntry"),
    id: ExternalAppSlug,
  }),
  z.strictObject({
    op: z.literal("diffCatalogUpdate"),
    appId: z.uuid(),
    catalogId: ExternalAppSlug.optional(),
  }),
]);

export interface ExternalAppsHandlerOptions {
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
  catalogUrl?: string | null;
  allowCatalogLoopbackHttp?: boolean;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return response.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new AccessError(413, "Manifest response is too large");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

async function validateAppTarget(
  rawUrl: string,
  label: string,
  resolveDns?: OutboundUrlOptions["resolveDns"],
) {
  try {
    return await validateOutboundTarget(rawUrl, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowHttp: true,
      ...(resolveDns ? { resolveDns } : {}),
    });
  } catch (error) {
    throw new AccessError(
      400,
      `${label}: ${error instanceof Error ? error.message : "Invalid URL"}`,
    );
  }
}

async function validateAppUrl(
  rawUrl: string,
  label: string,
  resolveDns?: OutboundUrlOptions["resolveDns"],
): Promise<URL> {
  try {
    return await validateOutboundUrl(rawUrl, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowHttp: true,
      ...(resolveDns ? { resolveDns } : {}),
    });
  } catch (error) {
    throw new AccessError(
      400,
      `${label}: ${error instanceof Error ? error.message : "Invalid URL"}`,
    );
  }
}

function assertSameOriginAppPath(
  baseUrl: string,
  relativePath: string,
  label: string,
): URL {
  let baseOrigin: string;
  let resolved: URL;
  try {
    baseOrigin = new URL(baseUrl).origin;
    resolved = new URL(relativePath, baseUrl);
  } catch {
    throw new AccessError(400, `${label}: Invalid relative URL`);
  }
  if (resolved.origin !== baseOrigin) {
    throw new AccessError(
      400,
      `${label}: URL origin mismatch with manifest baseUrl`,
    );
  }
  return resolved;
}

async function validateManifestUrls(
  manifest: ExternalAppManifest,
  resolveDns?: OutboundUrlOptions["resolveDns"],
): Promise<void> {
  const baseUrl = resolveExternalAppBaseUrl(manifest);
  const healthPath = resolveExternalAppHealthPath(manifest);
  const webhookPath = resolveExternalAppWebhookPath(manifest);
  if (baseUrl) {
    await validateAppUrl(baseUrl, "Manifest baseUrl", resolveDns);
    if (healthPath) {
      assertSameOriginAppPath(baseUrl, healthPath, "Manifest healthPath");
    }
    if (webhookPath) {
      assertSameOriginAppPath(baseUrl, webhookPath, "Manifest webhookPath");
    }
  }
}

export async function handleExternalApps(
  request: Request,
  workspace: Workspace,
  options: ExternalAppsHandlerOptions = {},
): Promise<Response> {
  try {
    if (!workspace) {
      throw new AccessError(404, "Persistence is disabled in demo mode");
    }
    if (request.headers.get("origin") !== workspace.config.baseURL) {
      throw new AccessError(403, "Untrusted request origin");
    }
    const principal = await workspace.principal(request.headers);
    if (
      principal.actor.kind !== "user" ||
      !principal.permissions.includes(APP_MANAGE) ||
      (await workspaceRole(
        workspace.platform.db,
        workspace.config.organizationId,
        principal.actor.id,
      )) !== "owner"
    ) {
      throw new AccessError(
        403,
        "Only workspace owners can manage external applications",
      );
    }

    const service = workspace.platform.ports.get(ExternalAppPort);
    if (!service) {
      throw new AccessError(
        404,
        "External applications are not supported in this workspace",
      );
    }

    const body = ExternalAppRouteInput.parse(
      await readJson(request, MAX_MANIFEST_BYTES),
    );
    const fetcher = options.fetcher;

    if (body.op === "fetchManifest") {
      const target = await validateAppTarget(
        body.url,
        "Manifest URL",
        options.resolveDns,
      );
      let response: Response;
      try {
        response = await fetchValidatedTarget(
          target,
          {
            method: "GET",
            headers: { accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          },
          fetcher,
        );
      } catch (error) {
        throw new AccessError(
          502,
          scrubSecrets(
            error instanceof Error
              ? `Failed to fetch manifest: ${error.message}`
              : "Failed to fetch manifest",
          ),
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AccessError(
          502,
          `Manifest URL responded with HTTP ${response.status}`,
        );
      }
      const rawText = await readBoundedText(response, MAX_MANIFEST_BYTES);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        throw new AccessError(400, "Manifest response is not valid JSON");
      }
      const inspected = service.inspectManifest(rawJson, principal.permissions);
      await validateManifestUrls(inspected.manifest, options.resolveDns);
      return Response.json(
        { result: inspected },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (body.op === "inspectManifest") {
      const inspected = service.inspectManifest(
        body.manifest,
        principal.permissions,
      );
      await validateManifestUrls(inspected.manifest, options.resolveDns);
      return Response.json(
        { result: inspected },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (body.op === "listCatalog") {
      const loaded = await loadIntegrationCatalog({
        ...(options.catalogUrl !== undefined
          ? { catalogUrl: options.catalogUrl }
          : {}),
        ...(fetcher ? { fetcher } : {}),
        ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        ...(options.allowCatalogLoopbackHttp !== undefined
          ? { allowLoopbackHttp: options.allowCatalogLoopbackHttp }
          : {}),
      });
      return Response.json(
        {
          result: {
            source: loaded.source,
            entries: loaded.catalog.entries,
          },
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (body.op === "inspectCatalogEntry") {
      const loaded = await loadIntegrationCatalog({
        ...(options.catalogUrl !== undefined
          ? { catalogUrl: options.catalogUrl }
          : {}),
        ...(fetcher ? { fetcher } : {}),
        ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        ...(options.allowCatalogLoopbackHttp !== undefined
          ? { allowLoopbackHttp: options.allowCatalogLoopbackHttp }
          : {}),
      });
      const entry = loaded.catalog.entries.find((item) => item.id === body.id);
      if (!entry) {
        throw new ActionError(
          "NOT_FOUND",
          `Catalog integration pack "${body.id}" not found`,
        );
      }
      let manifest: ExternalAppManifest;
      try {
        manifest = await loadCatalogPackManifest(entry, {
          source: loaded.source,
          ...(fetcher ? { fetcher } : {}),
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
          ...(options.allowCatalogLoopbackHttp !== undefined
            ? { allowLoopbackHttp: options.allowCatalogLoopbackHttp }
            : {}),
        });
      } catch (error) {
        throw new AccessError(
          502,
          scrubSecrets(
            error instanceof Error
              ? error.message
              : "Failed to load catalog integration pack",
          ),
        );
      }
      const inspected = service.inspectManifest(
        manifest,
        principal.permissions,
      );
      return Response.json(
        {
          result: {
            manifest: inspected.manifest,
            capabilities: inspected.capabilities,
            entry,
          },
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (body.op === "diffCatalogUpdate") {
      const catalogState = ExternalAppCatalogState.parse(
        await workspace.platform.runtime.execute(
          "workspace.externalApp.list",
          {},
          principal,
        ),
      );
      const installedApp = catalogState.apps.find(
        (app) => app.id === body.appId,
      );
      if (!installedApp) {
        throw new ActionError("NOT_FOUND", "External application not found");
      }
      const loaded = await loadIntegrationCatalog({
        ...(options.catalogUrl !== undefined
          ? { catalogUrl: options.catalogUrl }
          : {}),
        ...(fetcher ? { fetcher } : {}),
        ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        ...(options.allowCatalogLoopbackHttp !== undefined
          ? { allowLoopbackHttp: options.allowCatalogLoopbackHttp }
          : {}),
      });
      const targetCatalogId = body.catalogId ?? installedApp.slug;
      const entry = loaded.catalog.entries.find(
        (item) => item.id === targetCatalogId,
      );
      if (!entry) {
        throw new ActionError(
          "NOT_FOUND",
          `Catalog integration pack "${targetCatalogId}" not found`,
        );
      }
      let candidateManifest: ExternalAppManifest;
      try {
        candidateManifest = await loadCatalogPackManifest(entry, {
          source: loaded.source,
          ...(fetcher ? { fetcher } : {}),
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
          ...(options.allowCatalogLoopbackHttp !== undefined
            ? { allowLoopbackHttp: options.allowCatalogLoopbackHttp }
            : {}),
        });
      } catch (error) {
        throw new AccessError(
          502,
          scrubSecrets(
            error instanceof Error
              ? error.message
              : "Failed to load catalog integration pack",
          ),
        );
      }
      const diff = diffExternalAppManifests(
        installedApp.manifest,
        candidateManifest,
      );
      return Response.json(
        {
          result: {
            entry,
            manifest: candidateManifest,
            diff,
          },
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const target = await service.getForHealthCheck(
      workspace.platform.db,
      workspace.config.organizationId,
      body.id,
    );
    if (!target) {
      throw new ActionError("NOT_FOUND", "External application not found");
    }
    const healthUrl = assertSameOriginAppPath(
      target.baseUrl,
      target.healthPath,
      "Health URL",
    ).toString();
    const validatedHealthTarget = await validateAppTarget(
      healthUrl,
      "Health URL",
      options.resolveDns,
    );

    let status: "healthy" | "unhealthy";
    let healthError: string | null = null;
    try {
      const response = await fetchValidatedTarget(
        validatedHealthTarget,
        {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
        fetcher,
      );
      await response.body?.cancel().catch(() => {});
      if (response.ok) {
        status = "healthy";
      } else {
        status = "unhealthy";
        healthError = `Health check returned HTTP ${response.status}`;
      }
    } catch (error) {
      status = "unhealthy";
      healthError = scrubSecrets(
        error instanceof Error ? error.message : "Health check failed",
      );
    }

    const updated = await workspace.platform.runtime.execute(
      "workspace.externalApp.recordHealth",
      {
        id: target.id,
        status,
        checkedAt: new Date().toISOString(),
        error: healthError,
      },
      principal,
      randomUUID(),
    );
    return Response.json(
      { result: updated },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return actionErrorResponse(error);
  }
}
