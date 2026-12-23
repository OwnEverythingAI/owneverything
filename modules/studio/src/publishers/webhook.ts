import { createHmac } from "node:crypto";
import {
  PLUGIN_API_VERSION,
  StudioDestinationCapabilities,
  StudioTargetPlatform,
  StudioWebhookPublisherPort,
  type PluginManifest,
  type StudioDiscoveredDestination,
  type StudioPublisherAdapter,
  type StudioPublisherAdvanceInput,
  type StudioPublisherAdvanceResult,
  type StudioPublisherPreflightInput,
  type StudioPublisherPreflightResult,
  type StudioPublisherReconcileInput,
  type StudioPublisherReconcileResult,
} from "@owneverything/contracts";
import {
  safeOutboundFetch,
  scrubSecrets,
  validateOutboundUrlSyntax,
  type OutboundUrlOptions,
  type ServerPlugin,
} from "@owneverything/core";

export interface StudioWebhookPublisherOptions {
  readonly fetch?: typeof fetch | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

function signWebhookBody(
  secret: string,
  timestampSec: number,
  body: string,
): string {
  const mac = createHmac("sha256", secret)
    .update(`${timestampSec}.${body}`, "utf8")
    .digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

export function validateWebhookEndpointUrl(
  rawUrl: string,
  options: OutboundUrlOptions = {},
): URL {
  const syntax = validateOutboundUrlSyntax(rawUrl, {
    allowHttp: false,
    useEnvAllowedPrivateHosts: true,
    ...options,
  });
  if (syntax.url.search || syntax.url.hash) {
    throw new Error(
      "Webhook publisher URL must not contain query parameters or fragments",
    );
  }
  return syntax.url;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Webhook response body exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { rawText: text.slice(0, 300) };
  }
}

export function createStudioWebhookPublisherAdapter(
  options: StudioWebhookPublisherOptions = {},
): StudioPublisherAdapter {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outboundOpts: OutboundUrlOptions = {
    allowHttp: false,
    allowLoopbackHttp: options.allowLoopbackHttp ?? false,
    allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    useEnvAllowedPrivateHosts: true,
  };

  return {
    provider: "webhook",
    defaultProviderMode: "webhook_bridge",
    defaultAuthMode: "hmac_secret",
    supportsReconcile: true,

    async discoverDestinations(input): Promise<readonly StudioDiscoveredDestination[]> {
      if (!input.baseUrl) {
        throw new Error("Webhook connection requires a baseUrl");
      }
      const base = validateWebhookEndpointUrl(input.baseUrl, outboundOpts);
      const signingSecret =
        input.credentials["signingSecret"] ?? input.credentials["secret"] ?? "";
      const destinationsUrl = `${base.toString().replace(/\/+$/, "")}/destinations`;
      const timestampSec = Math.floor(Date.now() / 1000);
      const sig = signingSecret
        ? signWebhookBody(signingSecret, timestampSec, "")
        : "";

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = input.signal
        ? AbortSignal.any([input.signal, controller.signal])
        : controller.signal;

      try {
        const res = await safeOutboundFetch(
          destinationsUrl,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              ...(sig ? { "X-OwnEverything-Signature": sig } : {}),
            },
            signal,
          },
          {
            ...outboundOpts,
            ...(options.fetch ? { fetcher: options.fetch } : {}),
          },
        );
        if (res.ok) {
          const parsed = (await readBoundedJson(res)) as {
            destinations?: Array<Record<string, unknown>>;
          } | null;
          if (parsed && Array.isArray(parsed.destinations) && parsed.destinations.length > 0) {
            return parsed.destinations.map((item, idx) => {
              const rawPlatform =
                typeof item["targetPlatform"] === "string"
                  ? item["targetPlatform"]
                  : "webhook";
              const targetPlatform = StudioTargetPlatform.safeParse(rawPlatform)
                .success
                ? (rawPlatform as StudioTargetPlatform)
                : "webhook";
              return {
                targetPlatform,
                externalChannelId:
                  typeof item["externalChannelId"] === "string" &&
                  item["externalChannelId"].trim()
                    ? item["externalChannelId"].trim()
                    : `webhook-${idx + 1}`,
                canonicalPlatformAccountId:
                  typeof item["canonicalPlatformAccountId"] === "string" &&
                  item["canonicalPlatformAccountId"].trim()
                    ? item["canonicalPlatformAccountId"].trim()
                    : null,
                identityConfidence:
                  item["canonicalPlatformAccountId"] ? "verified" : "unverified",
                handle:
                  typeof item["handle"] === "string" ? item["handle"] : null,
                displayName:
                  typeof item["displayName"] === "string" &&
                  item["displayName"].trim()
                    ? item["displayName"].trim()
                    : base.host,
                avatarUrl: null,
                capabilities: StudioDestinationCapabilities.parse({
                  supportsText: true,
                  supportsImages: true,
                  supportsCarousel: true,
                  supportsVideo: true,
                  supportsSchedulingInProvider: true,
                  requiresPublicMediaUrl: false,
                  ...(typeof item["capabilities"] === "object" &&
                  item["capabilities"] !== null
                    ? (item["capabilities"] as Record<string, unknown>)
                    : {}),
                }),
              };
            });
          }
        } else {
          await res.body?.cancel();
        }
      } catch {
        // Optional discovery endpoint; fall through to default endpoint destination.
      } finally {
        clearTimeout(timer);
      }

      return [
        {
          targetPlatform: "webhook",
          externalChannelId: input.externalAccountId?.trim() || "default",
          canonicalPlatformAccountId: input.externalAccountId?.trim() || null,
          identityConfidence: input.externalAccountId ? "verified" : "unverified",
          handle: base.host,
          displayName: `Webhook (${base.host})`,
          avatarUrl: null,
          capabilities: StudioDestinationCapabilities.parse({
            supportsText: true,
            supportsImages: true,
            supportsCarousel: true,
            supportsVideo: true,
            supportsSchedulingInProvider: true,
            requiresPublicMediaUrl: false,
          }),
        },
      ];
    },

    preflight(
      input: StudioPublisherPreflightInput,
    ): StudioPublisherPreflightResult {
      const errors: string[] = [];
      const warnings: string[] = [];
      const hasCopy =
        input.payload.bodyText.trim().length > 0 ||
        input.payload.title.trim().length > 0;
      if (!hasCopy && input.payload.assets.length === 0) {
        errors.push("Publication requires copy or at least one media asset");
      }
      if (
        input.destination.capabilities.maxTextLength &&
        input.payload.bodyText.length >
          input.destination.capabilities.maxTextLength
      ) {
        errors.push(
          `Body exceeds destination limit of ${input.destination.capabilities.maxTextLength} characters`,
        );
      }
      if (
        input.destination.capabilities.requiresPublicMediaUrl &&
        input.payload.assets.length > 0 &&
        input.storageCapabilities &&
        !input.storageCapabilities.publicInternetPullReachable
      ) {
        errors.push(
          "Destination requires publicly reachable media URLs, but object storage is loopback-only",
        );
      }
      return { ok: errors.length === 0, errors, warnings };
    },

    async advance(
      input: StudioPublisherAdvanceInput,
    ): Promise<StudioPublisherAdvanceResult> {
      const baseUrl = input.connection.baseUrl;
      if (!baseUrl) {
        return {
          outcome: "terminal_error",
          errorCode: "missing_base_url",
          errorSummary: "Webhook connection is missing baseUrl",
        };
      }
      const signingSecret =
        input.connection.credentials["signingSecret"] ??
        input.connection.credentials["secret"] ??
        "";
      const extraSecrets = [
        signingSecret,
        input.connection.credentials["bearerToken"],
      ];

      let targetUrl: URL;
      try {
        targetUrl = validateWebhookEndpointUrl(baseUrl, outboundOpts);
      } catch (err) {
        return {
          outcome: "terminal_error",
          errorCode: "invalid_webhook_url",
          errorSummary: scrubSecrets(
            err instanceof Error ? err.message : "Invalid webhook URL",
            extraSecrets,
          ),
        };
      }

      const signedAssets = [];
      for (const asset of input.publication.payloadSnapshot.assets) {
        const presigned = await input.media.presignAssetGet(asset, 900);
        signedAssets.push({
          assetId: asset.assetId,
          role: asset.role,
          sortOrder: asset.sortOrder,
          altText: asset.altText,
          kind: asset.kind,
          filename: asset.filename,
          mimeType: asset.mimeType,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          width: asset.width,
          height: asset.height,
          durationMs: asset.durationMs,
          downloadUrl: presigned.url,
          downloadUrlExpiresAt: presigned.expiresAt,
        });
      }

      const bodyObj = {
        event: "studio.publication.dispatch",
        organizationId: input.organizationId,
        publicationId: input.publication.id,
        idempotencyKey: input.idempotencyKey,
        contentFingerprint: input.publication.contentFingerprint,
        destination: {
          id: input.destination.id,
          targetPlatform: input.destination.targetPlatform,
          externalChannelId: input.destination.externalChannelId,
          handle: input.destination.handle,
          displayName: input.destination.displayName,
        },
        schedulingMode: input.publication.schedulingMode,
        scheduledFor: input.publication.scheduledFor,
        timeZone: input.publication.timeZone,
        payload: {
          title: input.publication.payloadSnapshot.title,
          channel: input.publication.payloadSnapshot.channel,
          format: input.publication.payloadSnapshot.format,
          bodyText: input.publication.payloadSnapshot.bodyText,
          bodyJson: input.publication.payloadSnapshot.bodyJson,
          utmUrl: input.publication.payloadSnapshot.utmUrl,
          platformOptions: input.publication.payloadSnapshot.platformOptions,
          assets: signedAssets,
        },
        checkpoint: input.checkpoint,
      };
      const bodyJson = JSON.stringify(bodyObj);
      const timestampSec = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-OwnEverything-Idempotency-Key": input.idempotencyKey,
      };
      if (signingSecret) {
        headers["X-OwnEverything-Signature"] = signWebhookBody(
          signingSecret,
          timestampSec,
          bodyJson,
        );
      }
      if (input.connection.credentials["bearerToken"]) {
        headers["Authorization"] =
          `Bearer ${input.connection.credentials["bearerToken"]}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = AbortSignal.any([input.signal, controller.signal]);

      let response: Response;
      try {
        response = await safeOutboundFetch(
          targetUrl.toString(),
          {
            method: "POST",
            headers,
            body: bodyJson,
            signal,
          },
          {
            ...outboundOpts,
            ...(options.fetch ? { fetcher: options.fetch } : {}),
          },
        );
      } catch (err) {
        clearTimeout(timer);
        const msg = scrubSecrets(
          err instanceof Error ? err.message : "Webhook dispatch transport error",
          extraSecrets,
        );
        // Network/timeout after initiating POST could have been processed remotely -> uncertain!
        return {
          outcome: "uncertain",
          errorCode: "transport_uncertain",
          errorSummary: msg.slice(0, 400),
          checkpoint: {
            dispatchedAt: new Date().toISOString(),
            idempotencyKey: input.idempotencyKey,
          },
        };
      } finally {
        clearTimeout(timer);
      }

      const parsed = (await readBoundedJson(response).catch(() => null)) as
        | Record<string, unknown>
        | null;

      if (response.status === 202 || parsed?.["status"] === "processing") {
        const pollSeconds =
          typeof parsed?.["nextPollAfterSeconds"] === "number" &&
          parsed["nextPollAfterSeconds"] > 0
            ? Math.min(3600, parsed["nextPollAfterSeconds"])
            : 30;
        return {
          outcome: "processing",
          checkpoint: {
            ...(typeof parsed?.["checkpoint"] === "object" &&
            parsed["checkpoint"] !== null
              ? (parsed["checkpoint"] as Record<string, unknown>)
              : {}),
            jobId:
              typeof parsed?.["jobId"] === "string"
                ? parsed["jobId"]
                : input.idempotencyKey,
          },
          nextPollAt: new Date(Date.now() + pollSeconds * 1000),
          detail:
            typeof parsed?.["detail"] === "string"
              ? scrubSecrets(parsed["detail"], extraSecrets).slice(0, 300)
              : "Accepted for asynchronous processing",
        };
      }

      if (response.ok) {
        const externalPostId =
          typeof parsed?.["externalPostId"] === "string"
            ? parsed["externalPostId"].slice(0, 255)
            : typeof parsed?.["id"] === "string"
              ? parsed["id"].slice(0, 255)
              : null;
        const externalPostUrl =
          typeof parsed?.["externalPostUrl"] === "string"
            ? parsed["externalPostUrl"].slice(0, 1000)
            : typeof parsed?.["url"] === "string"
              ? parsed["url"].slice(0, 1000)
              : null;
        if (parsed?.["status"] === "requires_user_action") {
          return {
            outcome: "requires_user_action",
            externalPostId,
            externalPostUrl,
            detail:
              typeof parsed?.["detail"] === "string"
                ? scrubSecrets(parsed["detail"], extraSecrets).slice(0, 400)
                : "Publisher requires user completion in external app",
          };
        }
        return {
          outcome: "published",
          externalPostId,
          externalPostUrl,
          detail:
            typeof parsed?.["detail"] === "string"
              ? scrubSecrets(parsed["detail"], extraSecrets).slice(0, 400)
              : "Published via webhook bridge",
        };
      }

      if (response.status === 429 || response.status === 503 || response.status === 502) {
        const retryAfterRaw = response.headers.get("retry-after");
        const retryAfterMs =
          retryAfterRaw && /^\d+$/.test(retryAfterRaw)
            ? Math.min(3600, Number.parseInt(retryAfterRaw, 10)) * 1000
            : 60_000;
        return {
          outcome: "retryable_error",
          errorCode: `http_${response.status}`,
          errorSummary: `Webhook endpoint returned HTTP ${response.status}`,
          retryAfterMs,
        };
      }

      if (response.status === 504 || response.status >= 500) {
        return {
          outcome: "uncertain",
          errorCode: `http_${response.status}`,
          errorSummary: `Webhook endpoint returned ambiguous HTTP ${response.status}`,
          checkpoint: {
            dispatchedAt: new Date().toISOString(),
            idempotencyKey: input.idempotencyKey,
          },
        };
      }

      return {
        outcome: "terminal_error",
        errorCode: `http_${response.status}`,
        errorSummary: scrubSecrets(
          typeof parsed?.["error"] === "string"
            ? parsed["error"]
            : `Webhook endpoint rejected publication with HTTP ${response.status}`,
          extraSecrets,
        ).slice(0, 400),
      };
    },

    async reconcile(
      input: StudioPublisherReconcileInput,
    ): Promise<StudioPublisherReconcileResult> {
      const baseUrl = input.connection.baseUrl;
      if (!baseUrl) {
        return { outcome: "uncertain", detail: "Missing webhook baseUrl" };
      }
      const signingSecret =
        input.connection.credentials["signingSecret"] ??
        input.connection.credentials["secret"] ??
        "";
      const extraSecrets = [
        signingSecret,
        input.connection.credentials["bearerToken"],
      ];

      let reconcileBase: URL;
      try {
        reconcileBase = validateWebhookEndpointUrl(
          input.connection.credentials["reconcileUrl"] || baseUrl,
          outboundOpts,
        );
      } catch {
        return { outcome: "uncertain", detail: "Invalid webhook reconcile URL" };
      }

      const endpointPath = input.connection.credentials["reconcileUrl"]
        ? reconcileBase.toString().replace(/\/+$/, "")
        : `${reconcileBase.toString().replace(/\/+$/, "")}/reconcile`;
      const reconcileUrl = `${endpointPath}?idempotencyKey=${encodeURIComponent(input.idempotencyKey)}`;
      const timestampSec = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "X-OwnEverything-Idempotency-Key": input.idempotencyKey,
      };
      if (signingSecret) {
        headers["X-OwnEverything-Signature"] = signWebhookBody(
          signingSecret,
          timestampSec,
          input.idempotencyKey,
        );
      }
      if (input.connection.credentials["bearerToken"]) {
        headers["Authorization"] =
          `Bearer ${input.connection.credentials["bearerToken"]}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = AbortSignal.any([input.signal, controller.signal]);

      try {
        const res = await safeOutboundFetch(
          reconcileUrl,
          { method: "GET", headers, signal },
          {
            ...outboundOpts,
            ...(options.fetch ? { fetcher: options.fetch } : {}),
          },
        );
        if (res.status === 404) {
          await res.body?.cancel();
          return {
            outcome: "not_published",
            detail: "Webhook endpoint reported publication was not received",
          };
        }
        if (!res.ok) {
          await res.body?.cancel();
          return {
            outcome: "uncertain",
            detail: `Reconcile endpoint returned HTTP ${res.status}`,
          };
        }
        const parsed = (await readBoundedJson(res)) as Record<
          string,
          unknown
        > | null;
        const status = parsed?.["status"];
        if (status === "published") {
          return {
            outcome: "published",
            externalPostId:
              typeof parsed?.["externalPostId"] === "string"
                ? parsed["externalPostId"]
                : null,
            externalPostUrl:
              typeof parsed?.["externalPostUrl"] === "string"
                ? parsed["externalPostUrl"]
                : null,
            detail: "Reconciled as published via webhook endpoint",
          };
        }
        if (status === "requires_user_action") {
          return {
            outcome: "requires_user_action",
            externalPostId:
              typeof parsed?.["externalPostId"] === "string"
                ? parsed["externalPostId"]
                : null,
            externalPostUrl:
              typeof parsed?.["externalPostUrl"] === "string"
                ? parsed["externalPostUrl"]
                : null,
            detail:
              typeof parsed?.["detail"] === "string"
                ? scrubSecrets(parsed["detail"], extraSecrets).slice(0, 400)
                : "Reconciled: external action required",
          };
        }
        if (status === "not_found" || status === "not_published") {
          return {
            outcome: "not_published",
            detail: "Reconciled: remote publisher confirmed not published",
          };
        }
        if (status === "processing") {
          return {
            outcome: "still_processing",
            nextPollAt: new Date(Date.now() + 30_000),
            detail: "Reconciled: still processing remotely",
          };
        }
        return {
          outcome: "uncertain",
          detail: "Reconcile response did not specify a recognized status",
        };
      } catch (err) {
        return {
          outcome: "uncertain",
          detail: scrubSecrets(
            err instanceof Error ? err.message : "Reconcile transport error",
            extraSecrets,
          ).slice(0, 300),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const studioWebhookPublisherManifest: PluginManifest = {
  name: "studio-publisher-webhook",
  version: "0.9.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Signed HTTPS webhook bridge publisher adapter implementing studio.publisher.webhook.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [StudioWebhookPublisherPort.key],
};

export function studioWebhookPublisherPlugin(
  options: StudioWebhookPublisherOptions = {},
): ServerPlugin {
  const adapter = createStudioWebhookPublisherAdapter(options);
  return {
    manifest: studioWebhookPublisherManifest,
    install({ ports }) {
      ports.provide(
        studioWebhookPublisherManifest.name,
        StudioWebhookPublisherPort,
        adapter,
      );
    },
  };
}
