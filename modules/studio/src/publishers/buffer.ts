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

const DEFAULT_BUFFER_GRAPHQL_URL = "https://api.buffer.com";
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface StudioBufferPublisherOptions {
  readonly apiUrl?: string | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

const DISCOVER_CHANNELS_QUERY = `
query StudioDiscoverChannels {
  account {
    organizations {
      id
      channels {
        id
        name
        displayName
        service
        serviceId
        avatar
      }
    }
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
}): Promise<{ status: number; body: Record<string, unknown> | null }> {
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

  const reader = res.body?.getReader();
  if (!reader) {
    return { status: res.status, body: null };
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
  if (!text) return { status: res.status, body: null };
  try {
    return {
      status: res.status,
      body: JSON.parse(text) as Record<string, unknown>,
    };
  } catch {
    return { status: res.status, body: null };
  }
}

export function createStudioBufferPublisherAdapter(
  options: StudioBufferPublisherOptions = {},
): StudioPublisherAdapter {
  const apiUrl = options.apiUrl?.trim() || DEFAULT_BUFFER_GRAPHQL_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outboundOpts: OutboundUrlOptions = {
    allowHttp: options.allowLoopbackHttp ?? false,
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
      const token =
        input.credentials["apiKey"] ?? input.credentials["accessToken"] ?? "";
      if (!token) {
        throw new Error("Buffer connection requires an apiKey or accessToken");
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = input.signal
        ? AbortSignal.any([input.signal, controller.signal])
        : controller.signal;

      try {
        const { status, body } = await postBufferGraphql({
          url: apiUrl,
          token,
          query: DISCOVER_CHANNELS_QUERY,
          signal,
          outboundOpts,
          fetcher: options.fetch,
        });
        if (status < 200 || status >= 300 || !body) {
          throw new Error(`Buffer destination discovery failed (HTTP ${status})`);
        }
        const gqlErrors = body["errors"] as Array<{ message?: string }> | undefined;
        if (Array.isArray(gqlErrors) && gqlErrors.length > 0) {
          throw new Error(
            scrubSecrets(
              gqlErrors[0]?.message ?? "Buffer GraphQL discovery error",
              [token],
            ),
          );
        }
        const data = body["data"] as {
          account?: {
            organizations?: Array<{
              id?: string;
              channels?: Array<{
                id?: string;
                name?: string;
                displayName?: string;
                service?: string;
                serviceId?: string;
                avatar?: string;
              }>;
            }>;
          };
        };
        const orgs = data?.account?.organizations ?? [];
        const discovered: StudioDiscoveredDestination[] = [];
        for (const org of orgs) {
          for (const ch of org.channels ?? []) {
            if (!ch.id) continue;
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
      if (
        input.payload.assets.length > 0 &&
        input.storageCapabilities &&
        !input.storageCapabilities.publicInternetPullReachable
      ) {
        errors.push(
          "Buffer pulls media via public URLs, but this workspace uses loopback local storage. Configure S3/R2 object storage or use the Webhook Bridge.",
        );
      }
      if (input.payload.platformOptions.bufferSchedulingType === "notification") {
        warnings.push(
          "Buffer notification mode sends a mobile reminder instead of direct auto-publishing; final status will be requires_user_action.",
        );
      }
      return { ok: errors.length === 0, errors, warnings };
    },

    async advance(
      input: StudioPublisherAdvanceInput,
    ): Promise<StudioPublisherAdvanceResult> {
      const token =
        input.connection.credentials["apiKey"] ??
        input.connection.credentials["accessToken"] ??
        "";
      if (!token) {
        return {
          outcome: "terminal_error",
          errorCode: "missing_credentials",
          errorSummary: "Buffer connection is missing apiKey/accessToken",
        };
      }

      const images: Array<{ url: string; alt?: string }> = [];
      const videos: Array<{ url: string; title?: string }> = [];
      for (const asset of input.publication.payloadSnapshot.assets) {
        const presigned = await input.media.presignAssetGet(asset, 900);
        if (asset.kind === "image") {
          images.push({
            url: presigned.url,
            ...(asset.altText ? { alt: asset.altText } : {}),
          });
        } else if (asset.kind === "video") {
          videos.push({
            url: presigned.url,
            title: input.publication.payloadSnapshot.title,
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
          ...(images.length > 0 || videos.length > 0
            ? {
                assets: {
                  ...(images.length > 0 ? { images } : {}),
                  ...(videos.length > 0 ? { videos } : {}),
                },
              }
            : {}),
        },
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = AbortSignal.any([input.signal, controller.signal]);

      let status: number;
      let body: Record<string, unknown> | null;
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
        body = res.body;
      } catch (err) {
        clearTimeout(timer);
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

      if (status === 429 || status === 502 || status === 503) {
        return {
          outcome: "retryable_error",
          errorCode: `buffer_http_${status}`,
          errorSummary: `Buffer API returned transient HTTP ${status}`,
          retryAfterMs: 60_000,
        };
      }
      if (status >= 500) {
        return {
          outcome: "uncertain",
          errorCode: `buffer_http_${status}`,
          errorSummary: `Buffer API returned ambiguous HTTP ${status}`,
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

      const externalPostId = result.post.id ?? null;
      const externalPostUrl = result.post.externalLink ?? null;
      if (
        schedulingType === "notification" ||
        result.post.status === "needs_approval" ||
        result.post.status === "notification"
      ) {
        return {
          outcome: "requires_user_action",
          externalPostId,
          externalPostUrl,
          detail:
            "Queued in Buffer notification mode; confirm delivery in Buffer mobile app.",
        };
      }

      return {
        outcome: "published",
        externalPostId,
        externalPostUrl,
        detail:
          mode === "customScheduled"
            ? "Scheduled in Buffer"
            : "Dispatched to Buffer",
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
