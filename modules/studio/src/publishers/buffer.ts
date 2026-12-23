import {
  PLUGIN_API_VERSION,
  StudioBufferPublisherPort,
  StudioDestinationCapabilities,
  type PluginManifest,
  type StudioDiscoveredDestination,
  type StudioPublisherAdapter,
  type StudioPublisherAdvanceInput,
  type StudioPublisherAdvanceResult,
  type StudioPublisherPreflightInput,
  type StudioPublisherPreflightResult,
  type StudioTargetPlatform,
} from "@owneverything/contracts";
import {
  safeOutboundFetch,
  scrubSecrets,
  type OutboundUrlOptions,
  type ServerPlugin,
} from "@owneverything/core";
import {
  sanitizeExternalPostId,
  sanitizeExternalPostUrl,
} from "../shared.ts";

const DEFAULT_BUFFER_GRAPHQL_URL = "https://api.buffer.com";
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface StudioBufferPublisherOptions {
  readonly apiUrl?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

const DISCOVER_ORGANIZATIONS_QUERY = `
query StudioDiscoverOrganizations {
  account {
    organizations {
      id
    }
  }
}
`;

const DISCOVER_CHANNELS_QUERY = `
query StudioDiscoverChannels($input: ChannelsInput!) {
  channels(input: $input) {
    id
    name
    displayName
    service
    serviceId
    avatar
  }
}
`;

const CREATE_POST_MUTATION = `
mutation StudioCreatePost($input: CreatePostInput!) {
  createPost(input: $input) {
    ... on PostActionSuccess {
      post {
        id
        status
        via
        externalLink
      }
    }
    ... on MutationError {
      message
    }
  }
}
`;

const SUPPORTED_BUFFER_ROLES = new Set(["primary", "carousel_item"]);
const SUPPORTED_BUFFER_KINDS = new Set(["image", "video"]);

function mapBufferService(raw: string | undefined): StudioTargetPlatform {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "youtube") return "youtube";
  if (s === "instagram") return "instagram";
  if (s === "facebook") return "facebook";
  if (s === "linkedin") return "linkedin";
  if (s === "tiktok") return "tiktok";
  if (s === "twitter" || s === "x") return "x";
  return "custom";
}

function defaultCapabilitiesForPlatform(
  platform: StudioTargetPlatform,
): StudioDestinationCapabilities {
  return StudioDestinationCapabilities.parse({
    supportsText: platform !== "youtube",
    supportsImages: platform !== "youtube",
    supportsCarousel:
      platform === "instagram" ||
      platform === "linkedin" ||
      platform === "facebook" ||
      platform === "x",
    supportsVideo: true,
    supportsSchedulingInProvider: true,
    requiresPublicMediaUrl: true,
    maxTextLength:
      platform === "x"
        ? 280
        : platform === "instagram" || platform === "tiktok"
          ? 2200
          : platform === "linkedin"
            ? 3000
            : 5000,
    maxAssets: platform === "instagram" ? 10 : platform === "x" ? 4 : 10,
  });
}

async function postBufferGraphql(params: {
  url: string;
  token: string;
  query: string;
  variables?: Record<string, unknown>;
  signal: AbortSignal;
  outboundOpts: OutboundUrlOptions;
  fetcher?: typeof fetch | undefined;
}): Promise<{
  status: number;
  retryAfterMs: number;
  body: Record<string, unknown> | null;
  parseError: boolean;
}> {
  const res = await safeOutboundFetch(
    params.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${params.token}`,
      },
      body: JSON.stringify({
        query: params.query,
        ...(params.variables ? { variables: params.variables } : {}),
      }),
      signal: params.signal,
    },
    {
      ...params.outboundOpts,
      ...(params.fetcher ? { fetcher: params.fetcher } : {}),
    },
  );

  const retryAfterRaw = res.headers.get("retry-after");
  const retryAfterMs =
    retryAfterRaw && /^\d+$/.test(retryAfterRaw)
      ? Math.min(3600, Number.parseInt(retryAfterRaw, 10)) * 1000
      : 60_000;

  const reader = res.body?.getReader();
  if (!reader) {
    return { status: res.status, retryAfterMs, body: null, parseError: false };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Buffer API response exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return { status: res.status, retryAfterMs, body: null, parseError: false };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: res.status, retryAfterMs, body: null, parseError: true };
    }
    return {
      status: res.status,
      retryAfterMs,
      body: parsed as Record<string, unknown>,
      parseError: false,
    };
  } catch {
    return { status: res.status, retryAfterMs, body: null, parseError: true };
  }
}

export function createStudioBufferPublisherAdapter(
  options: StudioBufferPublisherOptions = {},
): StudioPublisherAdapter {
  const apiUrl = options.apiUrl?.trim() || DEFAULT_BUFFER_GRAPHQL_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Never allow plain HTTP on public hosts; allowLoopbackHttp only permits localhost/127.0.0.1 in tests/dev.
  const outboundOpts: OutboundUrlOptions = {
    allowHttp: false,
    allowLoopbackHttp: options.allowLoopbackHttp ?? false,
    allowPrivateNetwork: false,
    useEnvAllowedPrivateHosts: false,
  };

  return {
    provider: "buffer",
    defaultProviderMode: "aggregator_byos",
    defaultAuthMode: "api_key",
    supportsReconcile: false,

    async discoverDestinations(input): Promise<readonly StudioDiscoveredDestination[]> {
      const token = (
        input.credentials["apiKey"] ??
        input.credentials["accessToken"] ??
        ""
      ).trim();
      if (!token) {
        throw new Error("Buffer connection requires an apiKey or accessToken");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = input.signal
        ? AbortSignal.any([input.signal, controller.signal])
        : controller.signal;

      try {
        let orgIds: string[] = [];
        if (input.externalAccountId?.trim()) {
          orgIds = [input.externalAccountId.trim()];
        } else {
          const orgRes = await postBufferGraphql({
            url: apiUrl,
            token,
            query: DISCOVER_ORGANIZATIONS_QUERY,
            signal,
            outboundOpts,
            fetcher: options.fetch,
          });
          if (orgRes.status < 200 || orgRes.status >= 300 || !orgRes.body) {
            throw new Error(
              `Buffer organization discovery failed (HTTP ${orgRes.status})`,
            );
          }
          const gqlErrors = orgRes.body["errors"] as
            | Array<{ message?: string }>
            | undefined;
          if (Array.isArray(gqlErrors) && gqlErrors.length > 0) {
            throw new Error(
              scrubSecrets(
                gqlErrors[0]?.message ?? "Buffer GraphQL organization discovery error",
                [token],
              ),
            );
          }
          const data = orgRes.body["data"] as {
            account?: {
              organizations?: Array<{ id?: string }>;
            };
          };
          orgIds = (data?.account?.organizations ?? [])
            .map((o) => o.id?.trim() ?? "")
            .filter(Boolean);
        }

        const discovered: StudioDiscoveredDestination[] = [];
        const seenChannelIds = new Set<string>();
        for (const organizationId of orgIds) {
          const chRes = await postBufferGraphql({
            url: apiUrl,
            token,
            query: DISCOVER_CHANNELS_QUERY,
            variables: { input: { organizationId } },
            signal,
            outboundOpts,
            fetcher: options.fetch,
          });
          if (chRes.status < 200 || chRes.status >= 300 || !chRes.body) {
            throw new Error(
              `Buffer channel discovery failed (HTTP ${chRes.status})`,
            );
          }
          const gqlErrors = chRes.body["errors"] as
            | Array<{ message?: string }>
            | undefined;
          if (Array.isArray(gqlErrors) && gqlErrors.length > 0) {
            throw new Error(
              scrubSecrets(
                gqlErrors[0]?.message ?? "Buffer GraphQL channel discovery error",
                [token],
              ),
            );
          }
          const data = chRes.body["data"] as {
            channels?: Array<{
              id?: string;
              name?: string;
              displayName?: string;
              service?: string;
              serviceId?: string;
              avatar?: string;
            }>;
          };
          for (const ch of data?.channels ?? []) {
            if (!ch.id || seenChannelIds.has(ch.id)) continue;
            seenChannelIds.add(ch.id);
            const targetPlatform = mapBufferService(ch.service);
            discovered.push({
              targetPlatform,
              externalChannelId: ch.id,
              canonicalPlatformAccountId: ch.serviceId?.trim() || null,
              identityConfidence: ch.serviceId?.trim()
                ? "verified"
                : "unverified",
              handle: ch.name?.trim() || null,
              displayName: ch.displayName?.trim() || ch.name?.trim() || ch.id,
              avatarUrl: ch.avatar?.trim() || null,
              capabilities: defaultCapabilitiesForPlatform(targetPlatform),
            });
          }
        }
        return discovered;
      } finally {
        clearTimeout(timer);
      }
    },

    preflight(
      input: StudioPublisherPreflightInput,
    ): StudioPublisherPreflightResult {
      const errors: string[] = [];
      const warnings: string[] = [];

      if (
        input.payload.bodyText.trim().length === 0 &&
        input.payload.assets.length === 0
      ) {
        errors.push("Buffer publication requires post text or media assets");
      }
      if (
        input.destination.capabilities.maxTextLength &&
        input.payload.bodyText.length >
          input.destination.capabilities.maxTextLength
      ) {
        errors.push(
          `Text exceeds ${input.destination.targetPlatform} cap of ${input.destination.capabilities.maxTextLength} characters`,
        );
      }

      for (const asset of input.payload.assets) {
        if (!SUPPORTED_BUFFER_KINDS.has(asset.kind)) {
          errors.push(
            `Buffer does not support "${asset.kind}" asset "${asset.filename}"`,
          );
        }
        if (!SUPPORTED_BUFFER_ROLES.has(asset.role)) {
          errors.push(
            `Buffer does not support asset role "${asset.role}" ("${asset.filename}"); detach or change role to primary/carousel_item`,
          );
        }
      }
      if (
        input.destination.capabilities.maxAssets &&
        input.payload.assets.length > input.destination.capabilities.maxAssets
      ) {
        errors.push(
          `Attached media count (${input.payload.assets.length}) exceeds ${input.destination.targetPlatform} limit of ${input.destination.capabilities.maxAssets}`,
        );
      }

      if (
        input.payload.assets.length > 0 &&
        input.storageCapabilities &&
        !input.storageCapabilities.publicInternetPullReachable
      ) {
        errors.push(
          "Buffer pulls media via public URLs, but this workspace uses loopback local storage. Configure S3/R2 object storage or use the Webhook Bridge.",
        );
      }

      const opts = input.payload.platformOptions;
      const ignoredOptions: string[] = [];
      if (opts.firstComment) ignoredOptions.push("firstComment");
      if (opts.instagramCollaborators && opts.instagramCollaborators.length > 0) {
        ignoredOptions.push("instagramCollaborators");
      }
      if (opts.locationId) ignoredOptions.push("locationId");
      if (opts.shareToFeed !== undefined) ignoredOptions.push("shareToFeed");
      if (
        opts.youtubePrivacyStatus ||
        opts.youtubeCategoryId ||
        opts.youtubeMadeForKids !== undefined ||
        opts.youtubeContainsSyntheticMedia !== undefined
      ) {
        ignoredOptions.push("youtube*");
      }
      if (opts.webhookMeta && Object.keys(opts.webhookMeta).length > 0) {
        ignoredOptions.push("webhookMeta");
      }
      if (ignoredOptions.length > 0) {
        warnings.push(
          `Buffer adapter does not forward platform options: ${ignoredOptions.join(", ")}`,
        );
      }
      if (opts.bufferSchedulingType === "notification") {
        warnings.push(
          "Buffer notification mode sends a mobile reminder instead of direct auto-publishing; final status will be requires_user_action.",
        );
      }
      return { ok: errors.length === 0, errors, warnings };
    },

    async advance(
      input: StudioPublisherAdvanceInput,
    ): Promise<StudioPublisherAdvanceResult> {
      const token = (
        input.connection.credentials["apiKey"] ??
        input.connection.credentials["accessToken"] ??
        ""
      ).trim();
      if (!token) {
        return {
          outcome: "terminal_error",
          errorCode: "missing_credentials",
          errorSummary: "Buffer connection is missing apiKey/accessToken",
        };
      }

      const orderedAssets = [...input.publication.payloadSnapshot.assets].sort(
        (a, b) => a.sortOrder - b.sortOrder,
      );
      const assetInputs: Array<
        { image: { url: string; altText?: string } } | { video: { url: string } }
      > = [];
      for (const asset of orderedAssets) {
        if (
          !SUPPORTED_BUFFER_KINDS.has(asset.kind) ||
          !SUPPORTED_BUFFER_ROLES.has(asset.role)
        ) {
          return {
            outcome: "terminal_error",
            errorCode: "unsupported_buffer_asset",
            errorSummary: `Buffer does not support ${asset.kind} asset "${asset.filename}" with role "${asset.role}"`,
          };
        }
        const presigned = await input.media.presignAssetGet(asset, 900);
        if (asset.kind === "image") {
          assetInputs.push({
            image: {
              url: presigned.url,
              ...(asset.altText ? { altText: asset.altText } : {}),
            },
          });
        } else {
          assetInputs.push({
            video: {
              url: presigned.url,
            },
          });
        }
      }

      const schedulingType =
        input.publication.payloadSnapshot.platformOptions.bufferSchedulingType ??
        "automatic";
      const mode =
        input.publication.schedulingMode === "schedule_in_provider" &&
        input.publication.scheduledFor
          ? "customScheduled"
          : "shareNow";

      const postTextParts = [input.publication.payloadSnapshot.bodyText.trim()];
      if (
        input.publication.payloadSnapshot.utmUrl &&
        !input.publication.payloadSnapshot.bodyText.includes(
          input.publication.payloadSnapshot.utmUrl,
        )
      ) {
        postTextParts.push(input.publication.payloadSnapshot.utmUrl);
      }
      const text = postTextParts.filter(Boolean).join("\n\n");

      const variables: Record<string, unknown> = {
        input: {
          channelId: input.destination.externalChannelId,
          text,
          schedulingType,
          mode,
          ...(mode === "customScheduled" && input.publication.scheduledFor
            ? { dueAt: input.publication.scheduledFor }
            : {}),
          ...(assetInputs.length > 0 ? { assets: assetInputs } : {}),
        },
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = AbortSignal.any([input.signal, controller.signal]);

      let status: number;
      let retryAfterMs: number;
      let body: Record<string, unknown> | null;
      let parseError: boolean;
      try {
        const res = await postBufferGraphql({
          url: apiUrl,
          token,
          query: CREATE_POST_MUTATION,
          variables,
          signal,
          outboundOpts,
          fetcher: options.fetch,
        });
        status = res.status;
        retryAfterMs = res.retryAfterMs;
        body = res.body;
        parseError = res.parseError;
      } catch (err) {
        return {
          outcome: "uncertain",
          errorCode: "buffer_transport_uncertain",
          errorSummary: scrubSecrets(
            err instanceof Error ? err.message : "Buffer transport failure",
            [token],
          ).slice(0, 400),
        };
      } finally {
        clearTimeout(timer);
      }

      // Only HTTP 429 is safe for automatic retry; 502/503/5xx on Buffer (no idempotency key) MUST be uncertain!
      if (status === 429) {
        return {
          outcome: "retryable_error",
          errorCode: "buffer_http_429",
          errorSummary: "Buffer API returned HTTP 429 (rate limited)",
          retryAfterMs,
        };
      }
      if (status >= 500) {
        return {
          outcome: "uncertain",
          errorCode: `buffer_http_${status}`,
          errorSummary: `Buffer API returned ambiguous HTTP ${status}; verify in Buffer before retrying`,
        };
      }
      if (status >= 200 && status < 300 && (parseError || !body)) {
        return {
          outcome: "uncertain",
          errorCode: "buffer_invalid_2xx_response",
          errorSummary:
            "Buffer API returned HTTP 2xx with an unreadable or empty body; verify in Buffer",
        };
      }
      if (status < 200 || status >= 300 || !body) {
        return {
          outcome: "terminal_error",
          errorCode: `buffer_http_${status}`,
          errorSummary: `Buffer API rejected publication with HTTP ${status}`,
        };
      }

      const gqlErrors = body["errors"] as Array<{ message?: string }> | undefined;
      if (Array.isArray(gqlErrors) && gqlErrors.length > 0) {
        return {
          outcome: "terminal_error",
          errorCode: "buffer_graphql_error",
          errorSummary: scrubSecrets(
            gqlErrors[0]?.message ?? "Buffer GraphQL mutation failed",
            [token],
          ).slice(0, 400),
        };
      }

      const data = body["data"] as {
        createPost?: {
          post?: { id?: string; status?: string; externalLink?: string };
          message?: string;
        };
      };
      const result = data?.createPost;
      if (!result?.post) {
        return {
          outcome: "terminal_error",
          errorCode: "buffer_mutation_error",
          errorSummary: scrubSecrets(
            result?.message ?? "Buffer did not return a created post",
            [token],
          ).slice(0, 400),
        };
      }

      const externalPostId = sanitizeExternalPostId(result.post.id, [token]);
      const externalPostUrl = sanitizeExternalPostUrl(
        result.post.externalLink,
        [token],
      );
      const postStatus = (result.post.status ?? "").trim().toLowerCase();

      if (
        schedulingType === "notification" ||
        postStatus === "needs_approval" ||
        postStatus === "notification"
      ) {
        return {
          outcome: "requires_user_action",
          externalPostId,
          externalPostUrl,
          detail:
            "Queued in Buffer notification mode; confirm delivery in Buffer mobile app.",
        };
      }

      if (postStatus === "sent" || postStatus === "published") {
        return {
          outcome: "published",
          externalPostId,
          externalPostUrl,
          detail: "Published via Buffer",
        };
      }

      if (
        mode === "customScheduled" ||
        postStatus === "buffer" ||
        postStatus === "scheduled" ||
        postStatus === "queued"
      ) {
        return {
          outcome: "scheduled_in_provider",
          externalPostId,
          externalPostUrl,
          detail:
            mode === "customScheduled"
              ? "Scheduled in Buffer queue"
              : "Queued in Buffer for delivery",
        };
      }

      return {
        outcome: "uncertain",
        errorCode: "buffer_unrecognized_status",
        errorSummary: `Buffer created post (${externalPostId ?? "unknown"}) with unrecognized status "${result.post.status ?? ""}"; verify delivery in Buffer`,
      };
    },
  };
}

export const studioBufferPublisherManifest: PluginManifest = {
  name: "studio-publisher-buffer",
  version: "0.9.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Buffer GraphQL BYOS publisher adapter implementing studio.publisher.buffer.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [StudioBufferPublisherPort.key],
};

export function studioBufferPublisherPlugin(
  options: StudioBufferPublisherOptions = {},
): ServerPlugin {
  const adapter = createStudioBufferPublisherAdapter(options);
  return {
    manifest: studioBufferPublisherManifest,
    install({ ports }) {
      ports.provide(
        studioBufferPublisherManifest.name,
        StudioBufferPublisherPort,
        adapter,
      );
    },
  };
}
