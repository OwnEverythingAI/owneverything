import { createHmac } from "node:crypto";
import type {
  AgentRunOutcome,
  AgentRunRequest,
  AgentRunner,
} from "@owneverything/contracts";
import {
  fetchValidatedTarget,
  scrubSecrets,
  validateOutboundTarget,
  type OutboundUrlOptions,
  type ValidatedOutboundTarget,
} from "@owneverything/core";

export interface WebhookRunnerOptions {
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
}

export function signWebhookPayload(
  secret: string,
  timestampSec: string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `sha256=${digest}`;
}

export function createWebhookAgentRunner(
  options: WebhookRunnerOptions = {},
): AgentRunner {
  const fetcher = options.fetcher;

  return {
    kind: "webhook",
    async execute(
      request: AgentRunRequest,
      execOptions?: { signal?: AbortSignal },
    ): Promise<AgentRunOutcome> {
      if (execOptions?.signal?.aborted) {
        return {
          status: "failed",
          error: {
            code: "WEBHOOK_ABORTED",
            message: "Webhook delivery aborted before start",
          },
        };
      }
      if (!request.webhookUrl) {
        return {
          status: "failed",
          error: {
            code: "INVALID_INPUT",
            message: "Webhook runner requires a webhook URL",
          },
        };
      }

      let validatedTarget: ValidatedOutboundTarget;
      try {
        validatedTarget = await validateOutboundTarget(request.webhookUrl, {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        });
      } catch (err) {
        return {
          status: "failed",
          error: {
            code: "SSRF_BLOCKED",
            message: scrubSecrets(
              err instanceof Error ? err.message : "Invalid webhook URL",
              [request.runToken, request.webhookSecret],
            ),
          },
        };
      }

      if (execOptions?.signal?.aborted) {
        return {
          status: "failed",
          error: {
            code: "WEBHOOK_ABORTED",
            message: "Webhook delivery aborted before dispatch",
          },
        };
      }

      const payload = JSON.stringify({
        protocolVersion: 1,
        runId: request.runId,
        agentId: request.agentId,
        organizationId: request.organizationId,
        attempt: request.attempt,
        trigger: request.trigger,
        instructions: request.instructions,
        promptContext: request.promptContext,
        mcpUrl: request.mcpUrl ?? null,
        runToken: request.runToken ?? null,
        allowedActions: request.allowedActions,
        memoryScopes: request.memoryScopes,
        deadlineAt: request.deadlineAt,
      });

      const timestamp = String(Math.floor(Date.now() / 1000));
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-owneverything-event": "agent.run.wakeup",
        "x-owneverything-timestamp": timestamp,
      };
      if (request.webhookSecret) {
        headers["x-owneverything-signature"] = signWebhookPayload(
          request.webhookSecret,
          timestamp,
          payload,
        );
      }

      const timeoutMs = request.webhookTimeoutMs ?? 15_000;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      execOptions?.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetchValidatedTarget(
          validatedTarget,
          {
            method: "POST",
            headers,
            body: payload,
            redirect: "error",
            signal: controller.signal,
          },
          fetcher,
        );
        await response.body?.cancel().catch(() => {});
        if (!response.ok) {
          return {
            status: "uncertain",
            error: {
              code: "WEBHOOK_HTTP_ERROR",
              message: `Webhook endpoint returned HTTP ${response.status}`,
            },
          };
        }
        return {
          status: "running",
          summary: "Webhook wakeup delivered",
        };
      } catch (err) {
        return {
          status: "uncertain",
          error: {
            code: "WEBHOOK_DELIVERY_FAILED",
            message: scrubSecrets(
              err instanceof Error ? err.message : "Webhook delivery failed",
              [request.runToken, request.webhookSecret],
            ),
          },
        };
      } finally {
        clearTimeout(timer);
        execOptions?.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
