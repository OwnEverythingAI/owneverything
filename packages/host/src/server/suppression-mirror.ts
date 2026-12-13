import {
  PLUGIN_API_VERSION,
  SuppressionMirrorHttpBody,
  SuppressionMirrorHttpResult,
  SuppressionMirrorPort,
  type PluginManifest,
  type SuppressionMirrorAdapter,
} from "@owneverything/contracts";
import {
  signContextTimestampedHmac,
  validateOutboundUrlSyntax,
  type ServerPlugin,
} from "@owneverything/core";

export const SUPPRESSION_MIRROR_SIGNATURE_CONTEXT = "suppression-mirror";
export const DEFAULT_SUPPRESSION_MIRROR_TIMEOUT_MS = 10_000;

export interface ControlPlaneSuppressionMirrorConfig {
  readonly baseUrl: string;
  readonly secret: string;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly allowPrivateNetwork?: boolean | undefined;
  readonly allowHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetcher?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

/**
 * Resolves the optional Control Plane suppression-mirror configuration from
 * environment variables (`OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED=1` +
 * `OWNEVERYTHING_CONTROL_PLANE_URL` + `OWNEVERYTHING_TICK_SECRET`).
 * Returns `undefined` when unconfigured, disabled, or misconfigured so a bad
 * URL never prevents platform startup.
 */
export function resolveControlPlaneSuppressionMirrorConfig(
  env: NodeJS.ProcessEnv = process.env,
): ControlPlaneSuppressionMirrorConfig | undefined {
  if (env["OWNEVERYTHING_SUPPRESSION_MIRROR_ENABLED"]?.trim() !== "1") {
    return undefined;
  }
  const rawUrl = env["OWNEVERYTHING_CONTROL_PLANE_URL"]?.trim();
  const rawSecret = env["OWNEVERYTHING_TICK_SECRET"]?.trim();
  if (!rawUrl || !rawSecret || rawSecret.length < 16) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    console.warn(
      "Ignoring invalid OWNEVERYTHING_CONTROL_PLANE_URL for suppression mirroring",
    );
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return undefined;
  }

  const allowInsecureHttp =
    env["OWNEVERYTHING_CONTROL_PLANE_ALLOW_INSECURE_HTTP"] === "1";
  const allowPrivateNetwork =
    env["OWNEVERYTHING_CONTROL_PLANE_ALLOW_PRIVATE_NETWORK"] === "1" ||
    allowInsecureHttp;
  const isLoopback = isLoopbackHostname(parsed.hostname);
  const allowLoopbackHttp =
    isLoopback && (allowInsecureHttp || env["NODE_ENV"] === "test");

  if (parsed.protocol === "http:" && !allowInsecureHttp && !allowLoopbackHttp) {
    console.warn(
      `Ignoring OWNEVERYTHING_CONTROL_PLANE_URL (${parsed.origin}) for suppression mirroring: HTTPS is required unless OWNEVERYTHING_CONTROL_PLANE_ALLOW_INSECURE_HTTP=1`,
    );
    return undefined;
  }

  const normalizedBase = rawUrl.replace(/\/+$/, "");
  const endpointUrl = `${normalizedBase}/api/internal/suppressions/mirror`;
  try {
    validateOutboundUrlSyntax(endpointUrl, {
      allowLoopbackHttp,
      allowPrivateNetwork,
      allowHttp: allowInsecureHttp,
    });
  } catch (error) {
    console.warn(
      `Ignoring OWNEVERYTHING_CONTROL_PLANE_URL (${parsed.origin}) for suppression mirroring: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }

  return {
    baseUrl: normalizedBase,
    secret: rawSecret,
    allowLoopbackHttp,
    allowPrivateNetwork,
    allowHttp: allowInsecureHttp,
  };
}

/**
 * HTTP `SuppressionMirrorAdapter` that posts domain-separated `v2` HMAC-signed
 * suppression batches to `${baseUrl}/api/internal/suppressions/mirror`.
 */
export function createControlPlaneSuppressionMirrorAdapter(
  config: ControlPlaneSuppressionMirrorConfig,
): SuppressionMirrorAdapter {
  const normalizedBase = config.baseUrl.replace(/\/+$/, "");
  const endpointUrl = `${normalizedBase}/api/internal/suppressions/mirror`;
  validateOutboundUrlSyntax(endpointUrl, {
    allowLoopbackHttp: config.allowLoopbackHttp ?? false,
    allowPrivateNetwork: config.allowPrivateNetwork ?? false,
    allowHttp: config.allowHttp ?? false,
  });

  if (!config.secret || config.secret.length < 16) {
    throw new Error(
      "Suppression mirror secret must be at least 16 characters",
    );
  }

  const fetcher = config.fetcher ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_SUPPRESSION_MIRROR_TIMEOUT_MS;
  const now = config.now ?? Date.now;

  return {
    async mirrorSuppressions(input) {
      if (input.suppressions.length === 0) {
        return { bufferedCount: 0 };
      }
      const payload = SuppressionMirrorHttpBody.parse(input);
      const rawBody = JSON.stringify(payload);
      const timestampSec = String(Math.floor(now() / 1000));
      const signature = signContextTimestampedHmac(
        SUPPRESSION_MIRROR_SIGNATURE_CONTEXT,
        config.secret,
        timestampSec,
        rawBody,
      );

      const response = await fetcher(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-OwnEverything-Timestamp": timestampSec,
          "X-OwnEverything-Signature": signature,
          "X-OwnEverything-Signature-Context":
            SUPPRESSION_MIRROR_SIGNATURE_CONTEXT,
        },
        body: rawBody,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const err = new Error(
          `Control Plane suppression mirror failed with HTTP ${response.status}`,
        ) as Error & { status?: number };
        err.status = response.status;
        throw err;
      }

      const json: unknown = await response.json().catch(() => null);
      const parsed = SuppressionMirrorHttpResult.safeParse(json);
      if (!parsed.success) {
        throw new Error(
          "Control Plane suppression mirror returned an invalid response body",
        );
      }
      return { bufferedCount: parsed.data.bufferedCount };
    },
  };
}

export const controlPlaneSuppressionMirrorManifest: PluginManifest = {
  name: "control-plane-suppression-mirror",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Mirrors live workspace email suppressions to the Control Plane buffer for rollback durability.",
  entities: [],
  permissions: [],
  publishes: [],
  subscribes: [],
  actions: [],
  provides: [SuppressionMirrorPort.key],
};

export function createControlPlaneSuppressionMirrorPlugin(
  config?: ControlPlaneSuppressionMirrorConfig,
): ServerPlugin {
  return {
    manifest: controlPlaneSuppressionMirrorManifest,
    install({ ports }) {
      if (!config) return;
      ports.provide(
        controlPlaneSuppressionMirrorManifest.name,
        SuppressionMirrorPort,
        createControlPlaneSuppressionMirrorAdapter(config),
      );
    },
  };
}
