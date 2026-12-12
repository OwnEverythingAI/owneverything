import path from "node:path";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  ScriptRunnerPort,
  type ScriptRunnerExecutionInput,
  type ScriptRunnerExecutionOutput,
  type ScriptRunnerService,
} from "@owneverything/contracts";
import {
  safeOutboundFetch,
  scrubSecrets,
  type OutboundUrlOptions,
  type ServerPlugin,
} from "@owneverything/core";

export const CLOUD_SANDBOX_COMMANDS = ["node", "python3", "sh", "bash"] as const;
export type CloudSandboxCommand = (typeof CLOUD_SANDBOX_COMMANDS)[number];

export const DEFAULT_CLOUD_SANDBOX_TIMEOUT_MS = 60_000;
export const MAX_CLOUD_SANDBOX_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export interface CloudScriptRunnerConfig {
  endpointUrl?: string;
  token?: string;
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
  allowLoopbackHttp?: boolean;
  allowPrivateNetwork?: boolean;
  allowHttp?: boolean;
  useEnvAllowedPrivateHosts?: boolean;
}

const CloudSandboxResponseSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string().optional().default(""),
  stderr: z.string().optional(),
});

const CloudSandboxErrorBodySchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
});

function isHostWorkingDirUnsupported(workingDir: string): boolean {
  return (
    workingDir.includes("..") ||
    path.posix.isAbsolute(workingDir) ||
    path.win32.isAbsolute(workingDir)
  );
}

function scrubToken(message: string, token: string): string {
  return scrubSecrets(message, [token]);
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Cloud sandbox response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Cloud sandbox response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

function formatHttpErrorDetail(rawText: string, token: string): string {
  const trimmed = scrubToken(rawText.trim(), token);
  if (!trimmed) return "";
  try {
    const parsed = CloudSandboxErrorBodySchema.safeParse(JSON.parse(trimmed));
    if (parsed.success) {
      const parts = [parsed.data.code, parsed.data.error].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
      if (parts.length > 0) {
        return scrubToken(parts.join(": "), token).slice(0, 1000);
      }
    }
  } catch {
    // Non-JSON error body; fall through to plain text.
  }
  return trimmed.slice(0, 1000);
}

/**
 * Creates a `ScriptRunnerService` that executes scheduled scripts over HTTP
 * against a remote cloud sandbox endpoint (`POST /v1/sandboxes/exec`).
 */
export function createCloudScriptRunner(
  config: CloudScriptRunnerConfig,
): ScriptRunnerService {
  const endpointUrl = config.endpointUrl?.trim() ?? "";
  const token = config.token?.trim() ?? "";
  if (!endpointUrl) {
    throw new Error("Cloud sandbox endpointUrl is required");
  }
  if (!token) {
    throw new Error("Cloud sandbox token is required");
  }

  const outboundOptions: OutboundUrlOptions & { fetcher?: typeof fetch } = {
    ...(config.allowLoopbackHttp !== undefined
      ? { allowLoopbackHttp: config.allowLoopbackHttp }
      : {}),
    ...(config.allowPrivateNetwork !== undefined
      ? { allowPrivateNetwork: config.allowPrivateNetwork }
      : {}),
    ...(config.allowHttp !== undefined ? { allowHttp: config.allowHttp } : {}),
    ...(config.useEnvAllowedPrivateHosts !== undefined
      ? { useEnvAllowedPrivateHosts: config.useEnvAllowedPrivateHosts }
      : {}),
    ...(config.resolveDns ? { resolveDns: config.resolveDns } : {}),
    ...(config.fetcher ? { fetcher: config.fetcher } : {}),
  };

  return {
    async run(
      input: ScriptRunnerExecutionInput,
    ): Promise<ScriptRunnerExecutionOutput> {
      const { scriptConfig } = input;

      if (scriptConfig.scriptPath) {
        throw new Error("Local scriptPath is not supported in cloud sandboxes");
      }
      if (scriptConfig.steps && scriptConfig.steps.length > 0) {
        throw new Error(
          "Multi-step local pipelines are not supported in cloud sandboxes",
        );
      }
      if (
        scriptConfig.workingDir !== undefined &&
        isHostWorkingDirUnsupported(scriptConfig.workingDir)
      ) {
        throw new Error("Host workingDir is not supported in cloud sandboxes");
      }

      const commandId = scriptConfig.commandId;
      if (
        !commandId ||
        !(CLOUD_SANDBOX_COMMANDS as readonly string[]).includes(commandId)
      ) {
        throw new Error(
          `Unsupported cloud sandbox commandId${commandId ? `: "${commandId}"` : ""}. Allowed commands: ${CLOUD_SANDBOX_COMMANDS.join(", ")}`,
        );
      }

      const timeoutMs =
        scriptConfig.timeoutMs ?? DEFAULT_CLOUD_SANDBOX_TIMEOUT_MS;
      if (timeoutMs > MAX_CLOUD_SANDBOX_TIMEOUT_MS) {
        throw new Error(
          `Cloud sandbox timeoutMs cannot exceed ${MAX_CLOUD_SANDBOX_TIMEOUT_MS}ms`,
        );
      }
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) {
        throw new Error("Cloud sandbox timeoutMs must be at least 1000ms");
      }

      const payload = {
        scheduleId: input.scheduleId,
        scheduleRunId: input.scheduleRunId,
        command: commandId,
        args: scriptConfig.args ?? [],
        ...(input.prompt ? { env: { OE_PROMPT: input.prompt } } : {}),
        timeoutMs,
      };

      const transportBufferMs = Math.min(
        5_000,
        Math.max(500, Math.floor(timeoutMs * 0.1)),
      );
      const timeoutSignal = AbortSignal.timeout(timeoutMs + transportBufferMs);
      const requestSignal = input.signal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : timeoutSignal;

      let response: Response;
      try {
        response = await safeOutboundFetch(
          endpointUrl,
          {
            method: "POST",
            redirect: "error",
            signal: requestSignal,
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json; charset=utf-8",
              Accept: "application/json",
            },
            body: JSON.stringify(payload),
          },
          outboundOptions,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Cloud sandbox request failed: ${scrubToken(message, token)}`,
        );
      }

      if (!response.ok) {
        let rawBody = "";
        try {
          rawBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
        } catch {
          // Ignore body read error on non-2xx; status still reported cleanly.
        }
        const detail = formatHttpErrorDetail(rawBody, token);
        throw new Error(
          scrubToken(
            `Cloud sandbox execution failed (${response.status})${detail ? `: ${detail}` : ""}`,
            token,
          ),
        );
      }

      let rawResponseText: string;
      try {
        rawResponseText = await readBoundedText(response, MAX_RESPONSE_BYTES);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Cloud sandbox response read failed: ${scrubToken(message, token)}`,
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawResponseText);
      } catch {
        throw new Error("Cloud sandbox returned invalid JSON response");
      }

      const parsed = CloudSandboxResponseSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new Error("Cloud sandbox returned an unexpected response shape");
      }

      return {
        exitCode: parsed.data.exitCode,
        stdout: parsed.data.stdout,
        ...(parsed.data.stderr !== undefined
          ? { stderr: parsed.data.stderr }
          : {}),
      };
    },
  };
}

/**
 * Optional capability adapter plugin providing `ScriptRunnerPort` backed by a
 * cloud sandbox endpoint. No-ops cleanly when `endpointUrl` or `token` is unset.
 */
export function createCloudScriptRunnerPlugin(
  config: CloudScriptRunnerConfig = {},
): ServerPlugin {
  const endpointUrl = config.endpointUrl?.trim();
  const token = config.token?.trim();
  return {
    manifest: {
      name: "cloud-sandbox",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description:
        "Optional cloud sandbox adapter for executing scheduled scripts.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [ScriptRunnerPort.key],
    },
    install({ ports }) {
      if (endpointUrl && token) {
        ports.provide(
          "cloud-sandbox",
          ScriptRunnerPort,
          createCloudScriptRunner({
            ...config,
            endpointUrl,
            token,
          }),
        );
      }
    },
  };
}
