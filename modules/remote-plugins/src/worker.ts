import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  RemoteRunRequest,
  RemoteRuntimeNotStarted,
  type RemotePluginRuntime,
  type RemoteRunHandle,
} from "@owneverything/contracts";
import type { ActionRuntime, Principal } from "@owneverything/core";
import { REMOTE_PLUGINS_WORKER } from "./index.ts";
import { RemoteRunClaim } from "./server.ts";

export { runExternalAppWebhooksOnce } from "./external-apps.ts";
export {
  DEFAULT_EXTERNAL_TOOL_LEASE_MS,
  defaultExternalToolExecutor,
  runExternalToolWorkerStep,
  type ExternalToolExecutionContext,
  type ExternalToolExecutionOutcome,
  type ExternalToolExecutor,
  type ExternalToolExternalLinkPayload,
  type ExternalToolWorkerOptions,
} from "./external-tools.ts";

export interface RemotePluginWorkerOptions {
  /** The workspace's public `/api/mcp` URL, which the sandbox calls. */
  gatewayUrl: string;
  /** How often to check the run and the runtime. Defaults to one second. */
  pollMs?: number;
  /**
   * How long to wait after the process ends for its result to be recorded.
   * Defaults to five seconds.
   */
  resultGraceMs?: number;
}

const Status = z.object({ status: z.string(), current: z.boolean() });
const terminal = new Set(["completed", "failed", "cancelled", "uncertain"]);

/**
 * Leases at most one queued run and supervises it to an outcome (ADR 0044).
 * Every runtime call happens outside a transaction. The worker never retries a
 * run on its own: a timeout, a lost start or a process that exits without a
 * result leaves the run uncertain for an owner to reconcile. Returns whether a
 * run was claimed.
 */
export async function runRemotePluginsOnce(
  runtime: ActionRuntime,
  organizationId: string,
  adapter: RemotePluginRuntime,
  options: RemotePluginWorkerOptions,
): Promise<boolean> {
  if (!adapter) throw new Error("runRemotePluginsOnce requires a runtime adapter");
  const gatewayUrl = z.url().parse(options.gatewayUrl);
  const pollMs = options.pollMs ?? 1000;
  const resultGraceMs = options.resultGraceMs ?? 5000;
  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: REMOTE_PLUGINS_WORKER },
    permissions: ["remote-plugins:run"],
  };
  const call = (name: string, input: unknown) =>
    runtime.execute(name, input, principal, `remote-plugins:${randomUUID()}`);
  if (!(await runtime.execute("remote-plugins.worker.pending", {}, principal)))
    return false;
  const { claim, credential } = RemoteRunClaim.parse(
    await call("remote-plugins.worker.claim", {}),
  );
  if (!claim || !credential) return false;
  const lease = { id: claim.id, leaseToken: claim.leaseToken };
  const finish = (outcome: string) =>
    call("remote-plugins.worker.finish", { ...lease, outcome });
  const request = RemoteRunRequest.parse({ ...claim.request, gatewayUrl });

  let handle: RemoteRunHandle;
  try {
    handle = await adapter.start(request, {
      runtime: claim.runtime,
      credential,
      limits: claim.limits,
    });
  } catch (error) {
    // Only a certain refusal is a failure; anything else may have started.
    await finish(error instanceof RemoteRuntimeNotStarted ? "not-started" : "lost");
    return true;
  }
  await call("remote-plugins.worker.started", { ...lease, handle });

  const deadline = Date.now() + claim.limits.timeoutSeconds * 1000;
  let endedAt: number | null = null;
  let ended = "exited";
  for (;;) {
    await sleep(pollMs);
    const run = Status.parse(
      await runtime.execute("remote-plugins.worker.status", lease, principal),
    );
    if (!run.current || terminal.has(run.status)) {
      // Cancelled (or reconciled) while running: the credential is already revoked.
      if (run.status === "cancelled") await adapter.cancel(handle).catch(() => {});
      return true;
    }
    if (Date.now() > deadline) {
      await adapter.cancel(handle).catch(() => {});
      await finish("timeout");
      return true;
    }
    if (endedAt === null) {
      const state = await adapter
        .status(handle)
        .then((s) => s.state)
        .catch(() => "unknown" as const);
      if (state === "exited" || state === "failed" || state === "cancelled") {
        endedAt = Date.now();
        ended = state === "exited" ? "exited" : "failed";
      }
    } else if (Date.now() - endedAt >= resultGraceMs) {
      await finish(ended);
      return true;
    }
  }
}
