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
import {
  sanitizeExternalPostId,
  sanitizeExternalPostUrl,
} from "../shared.ts";

export interface StudioWebhookPublisherOptions {
  readonly fetch?: typeof fetch | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h.startsWith("127.");
}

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

type BoundedJsonResult =
  | { ok: true; data: Record<string, unknown> | null }
  | { ok: false; error: string };

async function readBoundedJson(response: Response): Promise<BoundedJsonResult> {
  const reader = response.body?.getReader();
  if (!reader) return { ok: true, data: null };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return { ok: false, error: "Webhook response body exceeded size limit" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return { ok: true, data: null };
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return { ok: true, data: null };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Webhook response JSON must be an object" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Webhook returned malformed JSON body" };
  }
}

function parseRetryAfterMs(response: Response): number {
  const raw = response.headers.get("retry-after");
  if (raw && /^\d+$/.test(raw)) {
    return Math.min(3600, Number.parseInt(raw, 10)) * 1000;
  }
  return 60_000;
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

  async function executeReconcileRequest(
    input: StudioPublisherReconcileInput,
  ): Promise<
    | { kind: "result"; result: StudioPublisherReconcileResult }
    | { kind: "transient"; errorCode: string; detail: string; retryAfterMs: number }
  > {
    const baseUrl = input.connection.baseUrl;
    if (!baseUrl) {
      return {
        kind: "result",
        result: { outcome: "uncertain", detail: "Missing webhook baseUrl" },
      };
    }
    const signingSecret = (
      input.connection.credentials["signingSecret"] ??
      input.connection.credentials["secret"] ??
      ""
    ).trim();
    if (!signingSecret) {
      return {
        kind: "result",
        result: {
          outcome: "uncertain",
          detail: "Webhook connection is missing required signingSecret",
        },
      };
    }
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
      return {
        kind: "result",
        result: { outcome: "uncertain", detail: "Invalid webhook reconcile URL" },
      };
    }

    const endpointPath = input.connection.credentials["reconcileUrl"]
      ? reconcileBase.toString().replace(/\/+$/, "")
      : `${reconcileBase.toString().replace(/\/+$/, "")}/reconcile`;
    const reconcileUrl = `${endpointPath}?idempotencyKey=${encodeURIComponent(input.idempotencyKey)}`;
    const timestampSec = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-OwnEverything-Idempotency-Key": input.idempotencyKey,
      "X-OwnEverything-Signature": signWebhookBody(
        signingSecret,
        timestampSec,
        input.idempotencyKey,
      ),
    };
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
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
        await res.body?.cancel();
        return {
          kind: "transient",
          errorCode: `reconcile_http_${res.status}`,
          detail: `Reconcile endpoint returned transient HTTP ${res.status}`,
          retryAfterMs: parseRetryAfterMs(res),
        };
      }
      if (res.status === 404) {
        await res.body?.cancel();
        // Bare 404 can mean the /reconcile route is unimplemented — never treat as proof of non-publication.
        return {
          kind: "result",
          result: {
            outcome: "uncertain",
            detail:
              "Reconcile endpoint returned HTTP 404 (unimplemented or unknown); explicit 2xx not_published status is required",
          },
        };
      }
      if (!res.ok) {
        await res.body?.cancel();
        return {
          kind: "result",
          result: {
            outcome: "uncertain",
            detail: `Reconcile endpoint returned HTTP ${res.status}`,
          },
        };
      }
      const parsed = await readBoundedJson(res);
      if (!parsed.ok || !parsed.data) {
        return {
          kind: "result",
          result: {
            outcome: "uncertain",
            detail: parsed.ok
              ? "Reconcile endpoint returned an empty body"
              : parsed.error,
          },
        };
      }
      const data = parsed.data;
      const status = data["status"];
      const externalPostId = sanitizeExternalPostId(
        data["externalPostId"] ?? data["id"],
        extraSecrets,
      );
      const externalPostUrl = sanitizeExternalPostUrl(
        data["externalPostUrl"] ?? data["url"],
        extraSecrets,
      );
      if (status === "published") {
        return {
          kind: "result",
          result: {
            outcome: "published",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Reconciled as published via webhook endpoint",
          },
        };
      }
      if (status === "scheduled_in_provider") {
        return {
          kind: "result",
          result: {
            outcome: "scheduled_in_provider",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Reconciled as scheduled in remote publisher",
          },
        };
      }
      if (status === "requires_user_action") {
        return {
          kind: "result",
          result: {
            outcome: "requires_user_action",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Reconciled: external action required",
          },
        };
      }
      if (status === "not_found" || status === "not_published") {
        return {
          kind: "result",
          result: {
            outcome: "not_published",
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Reconciled: remote publisher confirmed not published",
          },
        };
      }
      if (status === "processing") {
        const pollSeconds =
          typeof data["nextPollAfterSeconds"] === "number" &&
          data["nextPollAfterSeconds"] > 0
            ? Math.min(3600, data["nextPollAfterSeconds"])
            : 30;
        return {
          kind: "result",
          result: {
            outcome: "still_processing",
            nextPollAt: new Date(Date.now() + pollSeconds * 1000),
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Reconciled: still processing remotely",
          },
        };
      }
      return {
        kind: "result",
        result: {
          outcome: "uncertain",
          detail: "Reconcile response did not specify a recognized status",
        },
      };
    } catch (err) {
      return {
        kind: "transient",
        errorCode: "reconcile_transport_error",
        detail: scrubSecrets(
          err instanceof Error ? err.message : "Reconcile transport error",
          extraSecrets,
        ).slice(0, 300),
        retryAfterMs: 30_000,
      };
    } finally {
      clearTimeout(timer);
    }
  }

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
      const signingSecret = (
        input.credentials["signingSecret"] ??
        input.credentials["secret"] ??
        ""
      ).trim();
      if (!signingSecret) {
        throw new Error("Webhook connection requires a non-empty signingSecret");
      }
      const defaultRequiresPublicMediaUrl = !isLoopbackHost(base.hostname);
      const destinationsUrl = `${base.toString().replace(/\/+$/, "")}/destinations`;
      const timestampSec = Math.floor(Date.now() / 1000);
      const sig = signWebhookBody(signingSecret, timestampSec, "");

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
              "X-OwnEverything-Signature": sig,
            },
            signal,
          },
          {
            ...outboundOpts,
            ...(options.fetch ? { fetcher: options.fetch } : {}),
          },
        );
        if (res.ok) {
          const parsed = await readBoundedJson(res);
          const destinations =
            parsed.ok && parsed.data && Array.isArray(parsed.data["destinations"])
              ? (parsed.data["destinations"] as Array<Record<string, unknown>>)
              : [];
          if (destinations.length > 0) {
            return destinations.map((item, idx) => {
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
                  requiresPublicMediaUrl: defaultRequiresPublicMediaUrl,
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
            requiresPublicMediaUrl: defaultRequiresPublicMediaUrl,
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
      const signingSecret = (
        input.connection.credentials["signingSecret"] ??
        input.connection.credentials["secret"] ??
        ""
      ).trim();
      if (!signingSecret) {
        return {
          outcome: "terminal_error",
          errorCode: "missing_signing_secret",
          errorSummary:
            "Webhook connection is missing required signingSecret; unsigned dispatch is disabled",
        };
      }
      const extraSecrets = [
        signingSecret,
        input.connection.credentials["bearerToken"],
      ];

      // Polling an already-accepted asynchronous job uses GET /reconcile instead of re-POSTing.
      if (input.checkpoint !== null) {
        const poll = await executeReconcileRequest({
          organizationId: input.organizationId,
          publication: input.publication,
          destination: input.destination,
          connection: input.connection,
          idempotencyKey: input.idempotencyKey,
          checkpoint: input.checkpoint,
          signal: input.signal,
        });
        if (poll.kind === "transient") {
          return {
            outcome: "retryable_error",
            errorCode: poll.errorCode,
            errorSummary: poll.detail,
            retryAfterMs: poll.retryAfterMs,
            checkpoint: input.checkpoint,
          };
        }
        const rec = poll.result;
        if (rec.outcome === "published") {
          return {
            outcome: "published",
            externalPostId: rec.externalPostId,
            externalPostUrl: rec.externalPostUrl,
            ...(rec.detail ? { detail: rec.detail } : {}),
          };
        }
        if (rec.outcome === "scheduled_in_provider") {
          return {
            outcome: "scheduled_in_provider",
            externalPostId: rec.externalPostId,
            externalPostUrl: rec.externalPostUrl,
            ...(rec.detail ? { detail: rec.detail } : {}),
          };
        }
        if (rec.outcome === "requires_user_action") {
          return {
            outcome: "requires_user_action",
            externalPostId: rec.externalPostId,
            externalPostUrl: rec.externalPostUrl,
            detail: rec.detail,
          };
        }
        if (rec.outcome === "still_processing") {
          return {
            outcome: "processing",
            checkpoint: input.checkpoint,
            nextPollAt: rec.nextPollAt,
            ...(rec.detail ? { detail: rec.detail } : {}),
          };
        }
        if (rec.outcome === "not_published") {
          return {
            outcome: "terminal_error",
            errorCode: "remote_not_published",
            errorSummary:
              rec.detail ?? "Remote webhook reported asynchronous job did not publish",
          };
        }
        return {
          outcome: "uncertain",
          errorCode: "poll_uncertain",
          errorSummary: rec.detail,
          checkpoint: input.checkpoint,
        };
      }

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

      // Explicitly build outbound bodyJson without internal editorial notes.
      const rawBodyJson = input.publication.payloadSnapshot.bodyJson;
      const outboundBodyJson = {
        ...(rawBodyJson.hook !== undefined ? { hook: rawBodyJson.hook } : {}),
        sections: rawBodyJson.sections,
        ...(rawBodyJson.cta !== undefined ? { cta: rawBodyJson.cta } : {}),
        hashtags: rawBodyJson.hashtags,
      };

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
          bodyJson: outboundBodyJson,
          utmUrl: input.publication.payloadSnapshot.utmUrl,
          platformOptions: input.publication.payloadSnapshot.platformOptions,
          assets: signedAssets,
        },
      };
      const bodyJson = JSON.stringify(bodyObj);
      const timestampSec = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-OwnEverything-Idempotency-Key": input.idempotencyKey,
        "X-OwnEverything-Signature": signWebhookBody(
          signingSecret,
          timestampSec,
          bodyJson,
        ),
      };
      if (input.connection.credentials["bearerToken"]) {
        headers["Authorization"] =
          `Bearer ${input.connection.credentials["bearerToken"]}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = AbortSignal.any([input.signal, controller.signal]);

      let response: Response;
      let parsed: BoundedJsonResult;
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
        // Keep the abort timer active until the response body has been fully read!
        parsed = await readBoundedJson(response);
      } catch (err) {
        const msg = scrubSecrets(
          err instanceof Error ? err.message : "Webhook dispatch transport error",
          extraSecrets,
        );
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

      const uncertainCheckpoint = {
        dispatchedAt: new Date().toISOString(),
        idempotencyKey: input.idempotencyKey,
      };

      if (response.status === 202) {
        if (!parsed.ok) {
          return {
            outcome: "uncertain",
            errorCode: "invalid_202_response",
            errorSummary: parsed.error,
            checkpoint: uncertainCheckpoint,
          };
        }
        const data = parsed.data;
        const pollSeconds =
          typeof data?.["nextPollAfterSeconds"] === "number" &&
          data["nextPollAfterSeconds"] > 0
            ? Math.min(3600, data["nextPollAfterSeconds"])
            : 30;
        return {
          outcome: "processing",
          checkpoint: {
            ...(typeof data?.["checkpoint"] === "object" &&
            data["checkpoint"] !== null
              ? (data["checkpoint"] as Record<string, unknown>)
              : {}),
            jobId:
              typeof data?.["jobId"] === "string"
                ? data["jobId"]
                : input.idempotencyKey,
          },
          nextPollAt: new Date(Date.now() + pollSeconds * 1000),
          detail:
            typeof data?.["detail"] === "string"
              ? scrubSecrets(data["detail"], extraSecrets).slice(0, 300)
              : "Accepted for asynchronous processing",
        };
      }

      if (response.ok) {
        if (!parsed.ok || !parsed.data) {
          return {
            outcome: "uncertain",
            errorCode: "invalid_webhook_response",
            errorSummary: parsed.ok
              ? "Webhook returned 2xx with an empty body; explicit status is required"
              : parsed.error,
            checkpoint: uncertainCheckpoint,
          };
        }
        const data = parsed.data;
        const status = data["status"];
        const externalPostId = sanitizeExternalPostId(
          data["externalPostId"] ?? data["id"],
          extraSecrets,
        );
        const externalPostUrl = sanitizeExternalPostUrl(
          data["externalPostUrl"] ?? data["url"],
          extraSecrets,
        );

        if (status === "processing") {
          const pollSeconds =
            typeof data["nextPollAfterSeconds"] === "number" &&
            data["nextPollAfterSeconds"] > 0
              ? Math.min(3600, data["nextPollAfterSeconds"])
              : 30;
          return {
            outcome: "processing",
            checkpoint: {
              ...(typeof data["checkpoint"] === "object" &&
              data["checkpoint"] !== null
                ? (data["checkpoint"] as Record<string, unknown>)
                : {}),
              jobId:
                typeof data["jobId"] === "string"
                  ? data["jobId"]
                  : input.idempotencyKey,
            },
            nextPollAt: new Date(Date.now() + pollSeconds * 1000),
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 300)
                : "Accepted for asynchronous processing",
          };
        }
        if (status === "published") {
          return {
            outcome: "published",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Published via webhook bridge",
          };
        }
        if (status === "scheduled_in_provider") {
          return {
            outcome: "scheduled_in_provider",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Scheduled in webhook bridge provider",
          };
        }
        if (status === "requires_user_action") {
          return {
            outcome: "requires_user_action",
            externalPostId,
            externalPostUrl,
            detail:
              typeof data["detail"] === "string"
                ? scrubSecrets(data["detail"], extraSecrets).slice(0, 400)
                : "Publisher requires user completion in external app",
          };
        }
        if (status === "failed") {
          return {
            outcome: "terminal_error",
            errorCode: "remote_failed",
            errorSummary: scrubSecrets(
              typeof data["error"] === "string"
                ? data["error"]
                : typeof data["detail"] === "string"
                  ? data["detail"]
                  : "Webhook reported publication failure",
              extraSecrets,
            ).slice(0, 400),
          };
        }
        return {
          outcome: "uncertain",
          errorCode: "unrecognized_webhook_status",
          errorSummary:
            "Webhook returned 2xx without a recognized status (published, scheduled_in_provider, processing, requires_user_action, failed)",
          checkpoint: uncertainCheckpoint,
        };
      }

      // Only HTTP 429 is proven pre-publish rate limiting and safe for automatic retry.
      if (response.status === 429) {
        return {
          outcome: "retryable_error",
          errorCode: "http_429",
          errorSummary: "Webhook endpoint returned HTTP 429 (rate limited)",
          retryAfterMs: parseRetryAfterMs(response),
        };
      }

      // 502/503/504/5xx on a first dispatch may occur AFTER upstream accepted the post -> uncertain!
      if (response.status >= 500) {
        return {
          outcome: "uncertain",
          errorCode: `http_${response.status}`,
          errorSummary: `Webhook endpoint returned ambiguous HTTP ${response.status}; reconcile before retrying`,
          checkpoint: uncertainCheckpoint,
        };
      }

      const errData = parsed.ok ? parsed.data : null;
      return {
        outcome: "terminal_error",
        errorCode: `http_${response.status}`,
        errorSummary: scrubSecrets(
          typeof errData?.["error"] === "string"
            ? errData["error"]
            : `Webhook endpoint rejected publication with HTTP ${response.status}`,
          extraSecrets,
        ).slice(0, 400),
      };
    },

    async reconcile(
      input: StudioPublisherReconcileInput,
    ): Promise<StudioPublisherReconcileResult> {
      const outcome = await executeReconcileRequest(input);
      if (outcome.kind === "transient") {
        return {
          outcome: "uncertain",
          detail: outcome.detail,
        };
      }
      return outcome.result;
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
