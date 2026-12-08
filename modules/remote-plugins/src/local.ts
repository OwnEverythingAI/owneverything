import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  PLUGIN_API_VERSION,
  RemotePluginRuntimePort,
  RemoteRunResult,
  RemoteRuntimeNotStarted,
  type PluginManifest,
  type RemotePluginRuntime,
  type RemoteRunHandle,
  type RemoteRunInvocation,
  type RemoteRuntimeStatus,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import { callGatewayTool } from "./gateway-client.ts";

/** A local file the adapter may execute when a manifest names its SHA-256. */
export interface LocalArtifact {
  /** The plugin file. Its checksum is computed at every start. */
  path: string;
  /** Defaults to the current Node executable. */
  command?: string;
  /** Defaults to `[path]`. */
  args?: readonly string[];
}

export interface LocalSubprocessConfig {
  artifacts: readonly LocalArtifact[];
  /** Used to forward a result printed on stdout to the gateway. */
  fetcher?: typeof fetch;
}

/** Envelope fields around the result itself. */
const ENVELOPE_BYTES = 4096;

interface Execution {
  child: ChildProcess;
  state: RemoteRuntimeStatus["state"];
  exitCode: number | null;
}

/**
 * Runs a remote plugin as a child process, for development and deterministic
 * tests. **This is not isolation**: the child runs as the worker's operating
 * system user, on the worker's network, and can read anything that user can.
 * It receives no environment variables except `PATH`, and the invocation
 * (including its run credential) on stdin. A JSON `RemoteRunResult` printed on
 * stdout is reported through the gateway with the run credential, exactly as
 * if the plugin had called `remote-plugins.run.complete` itself.
 */
export function createLocalSubprocessRuntime(
  config: LocalSubprocessConfig,
): RemotePluginRuntime {
  const executions = new Map<string, Execution>();
  const fetcher = config.fetcher ?? fetch;
  async function artifactFor(sha256: string) {
    for (const artifact of config.artifacts) {
      const path = resolve(artifact.path);
      try {
        const digest = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
        if (digest === sha256) return { ...artifact, path };
      } catch {
        // A missing file never matches.
      }
    }
    return null;
  }
  return {
    name: "local-subprocess",
    isolated: false,
    async start(request, { runtime, credential, limits }) {
      if (runtime.kind !== "artifact")
        throw new RemoteRuntimeNotStarted(
          "The local adapter runs artifacts named by SHA-256, not images",
        );
      const artifact = await artifactFor(runtime.sha256);
      if (!artifact)
        throw new RemoteRuntimeNotStarted(
          "No configured local artifact matches the manifest checksum",
        );
      const child = spawn(
        artifact.command ?? process.execPath,
        [...(artifact.args ?? [artifact.path])],
        {
          cwd: dirname(artifact.path),
          env: { PATH: process.env["PATH"] ?? "" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const id = randomUUID();
      const execution: Execution = { child, state: "running", exitCode: null };
      executions.set(id, execution);
      const limit = limits.maxResultBytes + ENVELOPE_BYTES;
      const chunks: Buffer[] = [];
      let size = 0;
      let overflow = false;
      child.stdout!.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          overflow = true;
          child.kill("SIGKILL");
        } else chunks.push(chunk);
      });
      // Plugin diagnostics may contain the credential or workspace data; never log them.
      child.stderr!.resume();
      child.stdin!.on("error", () => {});
      const timer = setTimeout(
        () => child.kill("SIGKILL"),
        limits.timeoutSeconds * 1000,
      );
      timer.unref();
      child.on("error", () => {
        clearTimeout(timer);
        if (execution.state === "running") execution.state = "failed";
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        void (async () => {
          if (execution.state === "running" && !overflow) {
            const result = parseResult(Buffer.concat(chunks).toString("utf8"));
            if (result && result.runId === request.runId)
              await callGatewayTool(
                request.gatewayUrl,
                credential,
                "remote-plugins.run.complete",
                { retryKey: "stdout-result", input: result },
                fetcher,
              ).catch(() => {});
          }
          execution.exitCode = code;
          if (execution.state === "running")
            execution.state = code === 0 && !overflow ? "exited" : "failed";
        })();
      });
      const invocation: RemoteRunInvocation = { ...request, credential };
      child.stdin!.end(JSON.stringify(invocation));
      return { adapter: "local-subprocess", id };
    },
    async status(handle: RemoteRunHandle) {
      const execution = executions.get(handle.id);
      if (!execution) return { state: "unknown" };
      return { state: execution.state, exitCode: execution.exitCode };
    },
    async cancel(handle: RemoteRunHandle) {
      const execution = executions.get(handle.id);
      if (!execution || execution.state !== "running") return;
      execution.state = "cancelled";
      execution.child.kill("SIGKILL");
    },
  };
}

function parseResult(stdout: string) {
  const text = stdout.trim();
  if (!text) return null;
  try {
    // Accept a single JSON document, or JSON on the last line after other output.
    const last = text.split(/\r?\n/).at(-1)!;
    const parsed = RemoteRunResult.safeParse(
      JSON.parse(text.startsWith("{") && text.endsWith("}") ? text : last),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const localRuntimeManifest: PluginManifest = {
  name: "remote-plugins-local",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Runs remote plugins as local child processes for development. Not isolated.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [RemotePluginRuntimePort.key],
};

/**
 * Provides the runtime port with the local subprocess adapter. Install it only
 * in development or tests; pass `undefined` to install nothing.
 */
export function localSubprocessRuntimePlugin(
  config: LocalSubprocessConfig | undefined,
): ServerPlugin {
  return {
    manifest: localRuntimeManifest,
    install({ ports }) {
      if (!config) return;
      ports.provide(
        localRuntimeManifest.name,
        RemotePluginRuntimePort,
        createLocalSubprocessRuntime(config),
      );
    },
  };
}
