import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  GITHUB_BODY_LIMIT,
  GitHubDeliveryId,
  GitHubEventInput,
  IngestGitHubEvent,
} from "@owneverything/contracts";
import { ActionError, type ActionRuntime } from "@owneverything/core";
import { GITHUB_EVENT_SERVICE } from "./index.ts";

/** Maximum accepted request body. Larger deliveries receive 413 before parsing. */
export const MAX_GITHUB_BODY_BYTES = 1024 * 1024;

/**
 * Host configuration binds the deployment's one webhook secret to exactly one
 * local workspace. Incoming JSON never selects a workspace or principal.
 */
export const GitHubWebhookConfig = z.strictObject({
  organizationId: z.string().min(1).max(200),
  secret: z.string().min(32).max(512),
});

/** GitHub's signature: `sha256=` and HMAC-SHA256 of the exact body bytes. */
export function signGitHub(secret: string, body: Uint8Array | string) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** The event names this slice records; any other is acknowledged with 202 and ignored. */
export const SUPPORTED_GITHUB_EVENTS = [
  "pull_request",
  "issues",
  "release",
  "workflow_run",
] as const;

const reply = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Field paths and issue codes only: never echo sender values. */
function issues(error: z.ZodError) {
  return error.issues.slice(0, 10).map((issue) => ({
    path: issue.path.map(String).join(".") || "(body)",
    code: issue.code,
  }));
}

function truncate(value: string | null | undefined) {
  const text = value ?? "";
  return text.length > GITHUB_BODY_LIMIT
    ? { body: text.slice(0, GITHUB_BODY_LIMIT), bodyTruncated: true }
    : { body: text, bodyTruncated: false };
}

// GitHub payloads carry many more fields; only these are read, and nothing else is kept.
const login = z.object({ login: z.string() }).nullable().optional();
const repository = z.object({
  name: z.string(),
  owner: z.object({ login: z.string() }),
});
const pullRequestPayload = z.object({
  action: z.string(),
  repository,
  requested_reviewer: login,
  pull_request: z.object({
    number: z.number(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.enum(["open", "closed"]),
    merged: z.boolean().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    draft: z.boolean().optional(),
    user: login,
    html_url: z.string(),
    head: z.object({ ref: z.string(), sha: z.string() }),
    requested_reviewers: z.array(z.object({ login: z.string() }).passthrough()).default([]),
    created_at: z.string(),
    updated_at: z.string(),
    closed_at: z.string().nullable().optional(),
  }),
});
const issuePayload = z.object({
  action: z.string(),
  repository,
  issue: z.object({
    number: z.number(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.enum(["open", "closed"]),
    user: login,
    html_url: z.string(),
    pull_request: z.unknown().optional(),
    created_at: z.string(),
    updated_at: z.string(),
    closed_at: z.string().nullable().optional(),
  }),
});
const releasePayload = z.object({
  action: z.string(),
  repository,
  release: z.object({
    id: z.number(),
    tag_name: z.string(),
    name: z.string().nullable().optional(),
    target_commitish: z.string(),
    author: login,
    html_url: z.string(),
    published_at: z.string().nullable(),
  }),
});
const workflowRunPayload = z.object({
  action: z.string(),
  repository,
  workflow_run: z.object({
    id: z.number(),
    run_number: z.number(),
    name: z.string().nullable().optional(),
    conclusion: z.string().nullable(),
    head_branch: z.string().nullable().optional(),
    head_sha: z.string(),
    actor: login,
    html_url: z.string(),
    updated_at: z.string(),
  }),
});

type Normalized =
  | { ignored: true }
  | {
      ignored: false;
      repository: { owner: string; name: string };
      event: z.input<typeof GitHubEventInput>;
    };

const prActions = GitHubEventInput.options[0].shape.action.options as readonly string[];
const issueActions = GitHubEventInput.options[1].shape.action.options as readonly string[];

/**
 * Map one GitHub payload onto the stored fields. Unsupported actions are
 * ignored; a payload missing fields the workspace needs throws a ZodError.
 */
export function normalizeGitHubEvent(name: string, payload: unknown): Normalized {
  const action = z.object({ action: z.string() }).safeParse(payload);
  const repo = (r: z.infer<typeof repository>) => ({ owner: r.owner.login, name: r.name });
  switch (name) {
    case "pull_request": {
      if (!action.success || !prActions.includes(action.data.action)) return { ignored: true };
      const p = pullRequestPayload.parse(payload);
      const pr = p.pull_request;
      const merged = Boolean(pr.merged || pr.merged_at);
      const occurredAt =
        p.action === "opened"
          ? pr.created_at
          : p.action === "closed"
            ? (pr.merged_at ?? pr.closed_at ?? pr.updated_at)
            : pr.updated_at;
      return {
        ignored: false,
        repository: repo(p.repository),
        event: {
          kind: "pull_request",
          action: p.action as never,
          number: pr.number,
          title: pr.title,
          ...truncate(pr.body),
          state: pr.state,
          merged,
          draft: pr.draft ?? false,
          authorLogin: pr.user?.login ?? null,
          url: pr.html_url,
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          // Team review requests have no login and are not mapped to members.
          requestedReviewers: pr.requested_reviewers
            .map((r) => r.login)
            .filter((l): l is string => typeof l === "string"),
          reviewer: p.action.startsWith("review_request")
            ? (p.requested_reviewer?.login ?? null)
            : null,
          occurredAt,
        },
      };
    }
    case "issues": {
      if (!action.success || !issueActions.includes(action.data.action)) return { ignored: true };
      const p = issuePayload.parse(payload);
      if (p.issue.pull_request !== undefined) return { ignored: true };
      const occurredAt =
        p.action === "opened"
          ? p.issue.created_at
          : p.action === "closed"
            ? (p.issue.closed_at ?? p.issue.updated_at)
            : p.issue.updated_at;
      return {
        ignored: false,
        repository: repo(p.repository),
        event: {
          kind: "issue",
          action: p.action as never,
          number: p.issue.number,
          title: p.issue.title,
          ...truncate(p.issue.body),
          state: p.issue.state,
          authorLogin: p.issue.user?.login ?? null,
          url: p.issue.html_url,
          occurredAt,
        },
      };
    }
    case "release": {
      if (!action.success || action.data.action !== "published") return { ignored: true };
      const p = releasePayload.parse(payload);
      return {
        ignored: false,
        repository: repo(p.repository),
        event: {
          kind: "release",
          action: "published",
          releaseId: p.release.id,
          tag: p.release.tag_name,
          title: p.release.name ?? "",
          target: p.release.target_commitish,
          authorLogin: p.release.author?.login ?? null,
          url: p.release.html_url,
          occurredAt: p.release.published_at ?? "",
        },
      };
    }
    case "workflow_run": {
      if (!action.success || action.data.action !== "completed") return { ignored: true };
      const p = workflowRunPayload.parse(payload);
      const run = p.workflow_run;
      return {
        ignored: false,
        repository: repo(p.repository),
        event: {
          kind: "workflow_run",
          action: "completed",
          runId: run.id,
          runNumber: run.run_number,
          workflowName: run.name || "Workflow",
          conclusion: run.conclusion as never,
          headRef: run.head_branch ?? null,
          headSha: run.head_sha,
          authorLogin: run.actor?.login ?? null,
          url: run.html_url,
          occurredAt: run.updated_at,
        },
      };
    }
    default:
      return { ignored: true };
  }
}

/**
 * Driving adapter (ADR 0023 rule 5, ADR 0049): authenticate the exact bytes,
 * bound the stream, normalize, then call the trusted ingest action. It
 * acknowledges only after the action's transaction commits; failures before
 * commit return a retryable status.
 */
export function createGitHubWebhookHandler(
  runtime: Pick<ActionRuntime, "execute">,
  configuration: z.input<typeof GitHubWebhookConfig>,
) {
  const config = GitHubWebhookConfig.parse(configuration);
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "POST required" });
    const signature = request.headers.get("x-hub-signature-256") ?? "";
    if (!/^sha256=[a-f0-9]{64}$/.test(signature))
      return reply(401, { error: "Invalid GitHub signature" });
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply(415, { error: "JSON required" });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_GITHUB_BODY_BYTES) return reply(413, { error: "Request too large" });
    const reader = request.body?.getReader();
    if (!reader) return reply(400, { error: "Body required" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > MAX_GITHUB_BODY_BYTES) {
          await reader.cancel();
          return reply(413, { error: "Request too large" });
        }
        chunks.push(part.value);
      }
    } catch {
      return reply(400, { error: "Unable to read request" });
    } finally {
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(signGitHub(config.secret, raw))))
      return reply(401, { error: "Invalid GitHub signature" });
    const name = request.headers.get("x-github-event") ?? "";
    const delivery = GitHubDeliveryId.safeParse(request.headers.get("x-github-delivery"));
    if (!delivery.success) return reply(400, { error: "Delivery ID required" });
    if (name === "ping") return reply(200, { ok: true, ping: true });
    if (!(SUPPORTED_GITHUB_EVENTS as readonly string[]).includes(name))
      return reply(202, { ok: true, ignored: true });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }
    let input: z.infer<typeof IngestGitHubEvent>;
    try {
      const normalized = normalizeGitHubEvent(name, parsed);
      if (normalized.ignored) return reply(202, { ok: true, ignored: true });
      const hook = request.headers.get("x-github-hook-id");
      input = IngestGitHubEvent.parse({
        deliveryId: delivery.data,
        repository: normalized.repository,
        hookId: hook && /^\d{1,20}$/.test(hook) ? hook : null,
        event: normalized.event,
      });
    } catch (error) {
      if (error instanceof z.ZodError)
        return reply(400, { error: "Invalid GitHub payload", issues: issues(error) });
      return reply(400, { error: "Invalid GitHub payload" });
    }
    const principal = {
      organizationId: config.organizationId,
      actor: { kind: "service" as const, id: GITHUB_EVENT_SERVICE },
      // Read grants let ingest validate detected references through public actions.
      permissions: ["github:ingest", "project:read", "support:read"],
    };
    try {
      const result = z
        .object({ itemId: z.string().nullable(), applied: z.boolean() })
        .parse(
          await runtime.execute(
            "github.event.ingest",
            input,
            principal,
            // One retry key per GitHub delivery; redeliveries reuse the receipt.
            `github:${delivery.data}`,
          ),
        );
      return reply(200, { ok: true, ...result });
    } catch (error) {
      // Never echo payloads, database errors or policy internals.
      if (error instanceof ActionError) {
        const status = { NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, INVALID_INPUT: 400 }[
          error.code
        ];
        const message = {
          NOT_FOUND: "Repository is not connected",
          FORBIDDEN: "Repository is not accepting deliveries",
          CONFLICT: "Delivery conflicted; retry",
          INVALID_INPUT: "Delivery was not accepted",
        }[error.code];
        return reply(status, { error: message });
      }
      if (error instanceof z.ZodError) return reply(400, { error: "Delivery was not accepted" });
      return reply(503, { error: "Delivery could not be recorded; retry" });
    }
  };
}
