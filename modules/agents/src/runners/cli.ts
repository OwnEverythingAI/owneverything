import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import type {
  AgentRunOutcome,
  AgentRunRequest,
  AgentRunner,
  CliRunnerPreset,
} from "@owneverything/contracts";
import { scrubSecrets } from "@owneverything/core";

export interface CliCommandSpec {
  command: string;
  args?: readonly string[] | undefined;
}

export type CliCommandMap = Partial<Record<CliRunnerPreset, CliCommandSpec>>;

export interface CliRunnerOptions {
  cliCommands?: CliCommandMap | undefined;
  tempRoot?: string | undefined;
}

const SAFE_COMMAND_PATTERN = /^[a-zA-Z0-9._/@:-]+$/;

const CliOutputJson = z.object({
  summary: z.string().optional(),
  response: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      costMicroUsd: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

function resolveCommandSpec(
  preset: CliRunnerPreset,
  customMap?: CliCommandMap,
): CliCommandSpec {
  const custom = customMap?.[preset];
  if (custom) return custom;

  const envMapRaw = process.env["OWNEVERYTHING_CLI_COMMANDS"]?.trim();
  if (envMapRaw) {
    try {
      const parsed = z
        .record(
          z.string(),
          z.strictObject({
            command: z.string().min(1),
            args: z.array(z.string()).optional(),
          }),
        )
        .parse(JSON.parse(envMapRaw));
      if (parsed[preset]) return parsed[preset];
    } catch {
      // Ignore malformed JSON override and fall through to single-binary overrides.
    }
  }

  const envKey =
    preset === "claude"
      ? "OWNEVERYTHING_CLI_COMMAND_CLAUDE"
      : preset === "codex"
        ? "OWNEVERYTHING_CLI_COMMAND_CODEX"
        : preset === "gemini"
          ? "OWNEVERYTHING_CLI_COMMAND_GEMINI"
          : preset === "ollama"
            ? "OWNEVERYTHING_CLI_COMMAND_OLLAMA"
            : "OWNEVERYTHING_CLI_COMMAND_OPENCLAW";
  const envCmd = process.env[envKey]?.trim();
  if (envCmd) {
    if (!SAFE_COMMAND_PATTERN.test(envCmd)) {
      throw new Error(`Unsafe CLI executable path for ${preset}`);
    }
    return { command: envCmd };
  }
  return { command: preset };
}

function buildCliArgs(
  preset: CliRunnerPreset,
  spec: CliCommandSpec,
  mcpConfigPath: string,
  mcpUrl: string,
  prompt: string,
  model?: string,
): string[] {
  if (spec.args?.length) {
    return [...spec.args, "--mcp-config", mcpConfigPath];
  }
  if (preset === "claude") {
    return [
      "--print",
      "--mcp-config",
      mcpConfigPath,
      "--strict-mcp-config",
      prompt,
    ];
  }
  if (preset === "codex") {
    return [
      "-c",
      `mcp_servers.owneverything.url=${JSON.stringify(mcpUrl)}`,
      "-c",
      'mcp_servers.owneverything.bearer_token_env_var="OWNEVERYTHING_RUN_TOKEN"',
      "exec",
      "--skip-git-repo-check",
      prompt,
    ];
  }
  if (preset === "gemini") {
    return ["-p", prompt, "--output-format", "json"];
  }
  if (preset === "ollama") {
    return ["run", model?.trim() || "llama3.2", prompt];
  }
  if (basename(spec.command) === "agy") {
    return ["-p", prompt, "--output-format", "json"];
  }
  return ["run", "--mcp-config", mcpConfigPath, prompt];
}

function buildScrubbedEnv(
  tempDir: string,
  mcpConfigPath: string,
  request: AgentRunRequest,
  preset: CliRunnerPreset,
): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env["HOME"] ?? tempDir,
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TERM: "dumb",
    TMPDIR: tempDir,
    OWNEVERYTHING_MCP_CONFIG: mcpConfigPath,
    OWNEVERYTHING_AGENT_ID: request.agentId,
    OWNEVERYTHING_RUN_ID: request.runId,
    OWNEVERYTHING_CLI_PRESET: preset,
    ...(preset === "codex" && request.runToken
      ? { OWNEVERYTHING_RUN_TOKEN: request.runToken }
      : {}),
  };
}

function parseStructuredOutput(stdout: string): {
  summary?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    costMicroUsd?: number;
  };
} {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      const parsed = CliOutputJson.safeParse(JSON.parse(line));
      if (!parsed.success) continue;
      const summary = parsed.data.summary ?? parsed.data.response;
      if (summary || parsed.data.usage) {
        const usage = parsed.data.usage
          ? {
              ...(parsed.data.usage.inputTokens !== undefined
                ? { inputTokens: parsed.data.usage.inputTokens }
                : {}),
              ...(parsed.data.usage.outputTokens !== undefined
                ? { outputTokens: parsed.data.usage.outputTokens }
                : {}),
              ...(parsed.data.usage.costMicroUsd !== undefined
                ? { costMicroUsd: parsed.data.usage.costMicroUsd }
                : {}),
            }
          : undefined;
        return {
          ...(summary !== undefined ? { summary } : {}),
          ...(usage ? { usage } : {}),
        };
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return {};
}

export function createCliAgentRunner(
  options: CliRunnerOptions = {},
): AgentRunner {
  return {
    kind: "cli",
    async execute(
      request: AgentRunRequest,
      execOptions?: { signal?: AbortSignal },
    ): Promise<AgentRunOutcome> {
      if (execOptions?.signal?.aborted) {
        return {
          status: "failed",
          error: {
            code: "CLI_ABORTED",
            message: "CLI execution aborted before start",
          },
        };
      }
      const preset = request.cliPreset ?? "claude";
      if (!request.mcpUrl || !request.runToken) {
        return {
          status: "failed",
          error: {
            code: "INVALID_INPUT",
            message: "CLI runner requires mcpUrl and a scoped run credential",
          },
        };
      }

      let spec: CliCommandSpec;
      try {
        spec = resolveCommandSpec(preset, options.cliCommands);
      } catch (err) {
        return {
          status: "failed",
          error: {
            code: "INVALID_CLI_COMMAND",
            message: err instanceof Error ? err.message : "Invalid CLI command",
          },
        };
      }

      const tempDir = await mkdtemp(
        join(options.tempRoot ?? tmpdir(), "oe-agent-cli-"),
      );
      const mcpConfigPath = join(tempDir, "mcp-config.json");
      const secretsToScrub = [request.runToken];
      let activeChild: ReturnType<typeof spawn> | undefined;

      try {
        await chmod(tempDir, 0o700);
        const mcpConfig = {
          mcpServers: {
            owneverything: {
              type: "http",
              url: request.mcpUrl,
              headers: {
                Authorization: `Bearer ${request.runToken}`,
              },
            },
          },
        };
        await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), {
          mode: 0o600,
        });

        const prompt = [
          request.instructions.trim(),
          `Trigger: ${request.trigger.kind}${request.trigger.eventType ? ` (${request.trigger.eventType})` : ""}`,
          request.promptContext,
          request.trigger.payload !== undefined
            ? `Payload: ${JSON.stringify(request.trigger.payload)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");

        const args = buildCliArgs(
          preset,
          spec,
          mcpConfigPath,
          request.mcpUrl,
          prompt,
          request.model,
        );
        const env = buildScrubbedEnv(tempDir, mcpConfigPath, request, preset);
        const timeoutMs = request.cliTimeoutMs ?? 120_000;
        const cwd = request.cliWorkingDir?.trim() || tempDir;
        const maxCaptureBytes = 64 * 1024;

        const result = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
          stdout: string;
          stderr: string;
          timedOut: boolean;
        }>((resolve, reject) => {
          if (execOptions?.signal?.aborted) {
            resolve({
              code: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
              timedOut: true,
            });
            return;
          }

          const child = spawn(spec.command, args, {
            shell: false,
            cwd,
            env,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"],
          });
          activeChild = child;

          let stdout = "";
          let stderr = "";
          let timedOut = false;
          let settled = false;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          let forceResolveTimer: ReturnType<typeof setTimeout> | undefined;

          const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            if (forceResolveTimer) clearTimeout(forceResolveTimer);
            execOptions?.signal?.removeEventListener("abort", onAbort);
            cb();
          };

          const killProcessGroup = (sig: NodeJS.Signals) => {
            if (process.platform !== "win32" && child.pid) {
              try {
                process.kill(-child.pid, sig);
                return;
              } catch {
                // Fall back to direct child signal if group already exited.
              }
            }
            try {
              child.kill(sig);
            } catch {
              // ignore
            }
          };

          const terminate = () => {
            killProcessGroup("SIGTERM");
            killTimer = setTimeout(() => {
              killProcessGroup("SIGKILL");
              try {
                child.stdin.destroy();
                child.stdout.destroy();
                child.stderr.destroy();
              } catch {
                // ignore
              }
              forceResolveTimer = setTimeout(() => {
                finish(() =>
                  resolve({
                    code: child.exitCode,
                    signal: "SIGKILL",
                    stdout,
                    stderr,
                    timedOut,
                  }),
                );
              }, 250);
              forceResolveTimer.unref?.();
            }, 2000);
            killTimer.unref?.();
          };

          const onAbort = () => {
            timedOut = true;
            terminate();
          };
          execOptions?.signal?.addEventListener("abort", onAbort, { once: true });

          const timer = setTimeout(() => {
            timedOut = true;
            terminate();
          }, timeoutMs);

          child.stdin.on("error", (err: NodeJS.ErrnoException) => {
            if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
              return;
            }
            finish(() => reject(err));
          });
          child.stdout.on("error", () => {});
          child.stderr.on("error", () => {});
          child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length < maxCaptureBytes) {
              stdout += chunk.toString("utf8", 0, maxCaptureBytes - stdout.length);
            }
          });
          child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < maxCaptureBytes) {
              stderr += chunk.toString("utf8", 0, maxCaptureBytes - stderr.length);
            }
          });
          child.on("error", (err) => finish(() => reject(err)));
          child.on("close", (code, signal) =>
            finish(() => resolve({ code, signal, stdout, stderr, timedOut })),
          );

          child.stdin.write(prompt);
          child.stdin.end();
        });

        const parsed = parseStructuredOutput(result.stdout);
        const scrubbedOut = scrubSecrets(
          parsed.summary ?? result.stdout.trim(),
          secretsToScrub,
        );
        const scrubbedErr = scrubSecrets(result.stderr.trim(), secretsToScrub);

        if (result.timedOut) {
          return {
            status: "uncertain",
            ...(parsed.usage
              ? { usage: { ...parsed.usage, selfReported: true } }
              : {}),
            error: {
              code: "CLI_TIMEOUT",
              message: "CLI subprocess timed out before exiting",
            },
          };
        }

        if (result.code !== 0) {
          return {
            status: "failed",
            ...(parsed.usage
              ? { usage: { ...parsed.usage, selfReported: true } }
              : {}),
            error: {
              code: "CLI_EXIT_ERROR",
              message:
                scrubbedErr ||
                scrubbedOut ||
                `CLI exited with code ${result.code ?? "unknown"}`,
            },
          };
        }

        return {
          status: "completed",
          summary: scrubbedOut || `Completed via ${preset} CLI`,
          ...(parsed.usage
            ? { usage: { ...parsed.usage, selfReported: true } }
            : {}),
        };
      } catch (err) {
        return {
          status: "failed",
          error: {
            code: "CLI_SPAWN_ERROR",
            message: scrubSecrets(
              err instanceof Error ? err.message : "CLI execution failed",
              secretsToScrub,
            ),
          },
        };
      } finally {
        if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
          if (process.platform !== "win32" && activeChild.pid) {
            try {
              process.kill(-activeChild.pid, "SIGKILL");
            } catch {
              try {
                activeChild.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          } else {
            try {
              activeChild.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  };
}
