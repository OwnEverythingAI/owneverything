import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  GITHUB_BODY_LIMIT,
  GitHubDeliveryId,
  GitHubEventInput,
  GitHubInstallationId,
  IngestGitHubEvent,
  IngestGitHubInstallationEvent,
} from "@owneverything/contracts";
import { ActionError, type ActionRuntime, type Principal } from "@owneverything/core";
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
  "installation",
  "installation_repositories",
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

const installationAccountPayload = z
  .object({
    login: z.string(),
    type: z.enum(["Organization", "User"]).optional(),
  })
  .nullable()
  .optional();

const installationPayload = z.object({
  action: z.string(),
  installation: z.object({
    id: z.number().int().positive(),
    account: installationAccountPayload,
    repository_selection: z.enum(["all", "selected"]).optional(),
    suspended_at: z.string().nullable().optional(),
  }),
});

const installationRepoEntry = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  full_name: z.string(),
});

const installationReposPayload = z.object({
  action: z.string(),
  repository_selection: z.enum(["all", "selected"]).optional(),
  installation: z.object({
    id: z.number().int().positive(),
    repository_selection: z.enum(["all", "selected"]).optional(),
  }),
  repositories_added: z.array(installationRepoEntry).default([]),
  repositories_removed: z.array(installationRepoEntry).default([]),
});

function normalizeInstallationRepo(entry: z.infer<typeof installationRepoEntry>) {
  const slash = entry.full_name.indexOf("/");
  if (slash <= 0 || slash === entry.full_name.length - 1) {
    throw new z.ZodError([
      {
        code: "custom",
        path: ["full_name"],
        message: "Invalid repository full_name",
      },
    ]);
  }
  return {
    externalId: String(entry.id),
    owner: entry.full_name.slice(0, slash),
    name: entry.name || entry.full_name.slice(slash + 1),
    fullName: entry.full_name,
  };
}

export type NormalizedInstallation =
  | { ignored: true }
  | {
      ignored: false;
      event: z.input<typeof IngestGitHubInstallationEvent>["event"];
    };

const installationActions = [
  "created",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted",
] as const;

export function normalizeGitHubInstallationEvent(
  name: string,
  payload: unknown,
): NormalizedInstallation {
  const action = z.object({ action: z.string() }).safeParse(payload);
  switch (name) {
    case "installation": {
      if (
        !action.success ||
        !(installationActions as readonly string[]).includes(action.data.action)
      )
        return { ignored: true };
      const p = installationPayload.parse(payload);
      return {
        ignored: false,
        event: {
          kind: "installation",
          action: p.action as (typeof installationActions)[number],
          githubInstallationId: String(p.installation.id),
          accountLogin: p.installation.account?.login ?? null,
          accountType: p.installation.account?.type ?? null,
          repositorySelection: p.installation.repository_selection ?? null,
          suspendedAt: p.installation.suspended_at ?? null,
        },
      };
    }
    case "installation_repositories": {
      if (
        !action.success ||
        (action.data.action !== "added" && action.data.action !== "removed")
      )
        return { ignored: true };
      const p = installationReposPayload.parse(payload);
      return {
        ignored: false,
        event: {
          kind: "installation_repositories",
          action: p.action as "added" | "removed",
          githubInstallationId: String(p.installation.id),
          repositorySelection:
            p.repository_selection ?? p.installation.repository_selection ?? null,
          repositoriesAdded: p.repositories_added.map(normalizeInstallationRepo),
          repositoriesRemoved: p.repositories_removed.map(normalizeInstallationRepo),
        },
      };
    }
    default:
      return { ignored: true };
  }
}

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
    if (name === "installation" || name === "installation_repositories") {
      let installationInput: z.infer<typeof IngestGitHubInstallationEvent>;
      try {
        const normalized = normalizeGitHubInstallationEvent(name, parsed);
        if (normalized.ignored) return reply(202, { ok: true, ignored: true });
        installationInput = IngestGitHubInstallationEvent.parse({
          deliveryId: delivery.data,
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
        permissions: ["github:ingest"],
      };
      try {
        const result = z
          .object({
            installationId: z.string().nullable(),
            applied: z.boolean(),
            change: z.string().nullable(),
          })
          .parse(
            await runtime.execute(
              "github.installation.webhook",
              installationInput,
              principal,
              `github:${delivery.data}`,
            ),
          );
        return reply(200, { ok: true, ...result });
      } catch (error) {
        if (error instanceof ActionError) {
          const status = { NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, INVALID_INPUT: 400 }[
            error.code
          ];
          const message = {
            NOT_FOUND: "Installation is not connected",
            FORBIDDEN: "Installation is not accepting deliveries",
            CONFLICT: "Delivery conflicted; retry",
            INVALID_INPUT: "Delivery was not accepted",
          }[error.code];
          return reply(status, { error: message });
        }
        if (error instanceof z.ZodError) return reply(400, { error: "Delivery was not accepted" });
        return reply(503, { error: "Delivery could not be recorded; retry" });
      }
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

const GITHUB_APP_STATE_CONTEXT = "owneverything:github-app-state:v1";
const GITHUB_APP_ENTITLEMENT_CONTEXT = "owneverything:github-app-entitlement:v1";
const GITHUB_ENTITLEMENT_HKDF_INFO = "owneverything:github:entitlement-v1";
const GITHUB_APP_STATE_DEFAULT_TTL_SECONDS = 600;
const GITHUB_APP_STATE_MAX_TTL_SECONDS = 900;
const GITHUB_APP_STATE_CLOCK_SKEW_SECONDS = 15;

export function deriveGitHubEntitlementSecret(authSecret: string): string {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      Buffer.alloc(0),
      Buffer.from(GITHUB_ENTITLEMENT_HKDF_INFO, "utf8"),
      32,
    ),
  ).toString("hex");
}

export const GitHubAppCallbackConfig = z.strictObject({
  organizationId: z.string().min(1).max(200),
  secret: z.string().min(32).max(512),
  entitlementSecret: z.string().min(32).max(512).optional(),
  baseURL: z.url(),
});

export interface GitHubAppCallbackOAuthVerifier {
  exchangeUserOAuthCode(input: {
    code: string;
    redirectUri?: string;
  }): Promise<{ accessToken: string }>;
  verifyUserInstallationAccess(input: {
    userAccessToken: string;
    githubInstallationId: string;
  }): Promise<boolean>;
  redirectUri?: string;
  requireOnInstall?: boolean;
}

const gitHubAppStateClaimsSchema = z.strictObject({
  v: z.literal(1),
  org: z.string().min(1).max(200),
  sub: z.string().min(1).max(200),
  nonce: z.string().min(16).max(128),
  iat: z.number().int(),
  exp: z.number().int(),
  returnTo: z.string().max(500).optional(),
});

const gitHubEntitlementClaimsSchema = z.strictObject({
  v: z.literal(1),
  org: z.string().min(1).max(200),
  sub: z.string().min(1).max(200),
  inst: GitHubInstallationId,
  nonce: z.string().min(16).max(128),
  iat: z.number().int(),
  exp: z.number().int(),
});

export function sanitizeGitHubReturnPath(raw: string | null | undefined): string {
  const fallback = "/github?view=repositories";
  if (!raw || typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  if (
    trimmed.includes("\\") ||
    trimmed.includes("://") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, "https://example.invalid");
    if (parsed.origin !== "https://example.invalid") return fallback;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

function appStateSigningKey(secret: string, organizationId: string): Buffer {
  return createHmac("sha256", secret)
    .update(JSON.stringify([GITHUB_APP_STATE_CONTEXT, organizationId]))
    .digest();
}

export function signGitHubAppState(params: {
  secret: string;
  organizationId: string;
  userId: string;
  nonce?: string;
  returnTo?: string;
  nowMs?: number;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.min(
    GITHUB_APP_STATE_MAX_TTL_SECONDS,
    Math.max(1, params.ttlSeconds ?? GITHUB_APP_STATE_DEFAULT_TTL_SECONDS),
  );
  const claims = {
    v: 1 as const,
    org: params.organizationId,
    sub: params.userId,
    nonce: params.nonce ?? randomUUID(),
    iat: nowSec,
    exp: nowSec + ttl,
    ...(params.returnTo ? { returnTo: sanitizeGitHubReturnPath(params.returnTo) } : {}),
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = createHmac("sha256", appStateSigningKey(params.secret, params.organizationId))
    .update(payload)
    .digest()
    .toString("base64url");
  return `${payload}.${sig}`;
}

export function verifyGitHubAppState(params: {
  secret: string;
  organizationId: string;
  userId: string;
  state: string | null | undefined;
  nowMs?: number;
}): { nonce: string; iat: number; exp: number; returnTo?: string } | null {
  if (!params.state || params.state.length > 4096) return null;
  const [payload, signature, extra] = params.state.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", appStateSigningKey(params.secret, params.organizationId))
    .update(payload)
    .digest();
  const provided = Buffer.from(signature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }
  let claims: z.infer<typeof gitHubAppStateClaimsSchema>;
  try {
    claims = gitHubAppStateClaimsSchema.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (claims.org !== params.organizationId || claims.sub !== params.userId) {
    return null;
  }
  if (claims.exp <= nowSec || claims.iat > nowSec + GITHUB_APP_STATE_CLOCK_SKEW_SECONDS) {
    return null;
  }
  if (claims.exp <= claims.iat || claims.exp - claims.iat > GITHUB_APP_STATE_MAX_TTL_SECONDS) {
    return null;
  }
  return {
    nonce: claims.nonce,
    iat: claims.iat,
    exp: claims.exp,
    ...(claims.returnTo ? { returnTo: sanitizeGitHubReturnPath(claims.returnTo) } : {}),
  };
}

function entitlementSigningKey(secret: string, organizationId: string): Buffer {
  return createHmac("sha256", secret)
    .update(JSON.stringify([GITHUB_APP_ENTITLEMENT_CONTEXT, organizationId]))
    .digest();
}

/**
 * Mints a deterministic, HMAC-signed entitlement proof bound to
 * `(organizationId, userId, githubInstallationId, nonce)`.
 * Deterministic for a fixed `(iat, exp, nonce)` so idempotent callback retries
 * produce identical `github.installation.connect` input fingerprints.
 */
export function signGitHubInstallationEntitlementProof(params: {
  secret: string;
  organizationId: string;
  userId: string;
  githubInstallationId: string;
  nonce?: string;
  iat?: number;
  exp?: number;
  nowMs?: number;
}): string {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const iat = params.iat ?? nowSec;
  const exp = params.exp ?? iat + GITHUB_APP_STATE_DEFAULT_TTL_SECONDS;
  const claims = {
    v: 1 as const,
    org: params.organizationId,
    sub: params.userId,
    inst: params.githubInstallationId,
    nonce: params.nonce ?? randomUUID(),
    iat,
    exp,
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = createHmac("sha256", entitlementSigningKey(params.secret, params.organizationId))
    .update(payload)
    .digest()
    .toString("base64url");
  return `${payload}.${sig}`;
}

export function verifyGitHubInstallationEntitlementProof(params: {
  secret: string;
  organizationId: string;
  userId: string;
  githubInstallationId: string;
  proof: string | null | undefined;
  nowMs?: number;
}): { nonce: string; exp: number } | null {
  if (!params.proof || params.proof.length > 4096) return null;
  const [payload, signature, extra] = params.proof.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = createHmac("sha256", entitlementSigningKey(params.secret, params.organizationId))
    .update(payload)
    .digest();
  const provided = Buffer.from(signature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }
  let claims: z.infer<typeof gitHubEntitlementClaimsSchema>;
  try {
    claims = gitHubEntitlementClaimsSchema.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (
    claims.org !== params.organizationId ||
    claims.sub !== params.userId ||
    claims.inst !== params.githubInstallationId
  ) {
    return null;
  }
  if (claims.exp <= nowSec || claims.iat > nowSec + GITHUB_APP_STATE_CLOCK_SKEW_SECONDS) {
    return null;
  }
  if (claims.exp <= claims.iat || claims.exp - claims.iat > GITHUB_APP_STATE_MAX_TTL_SECONDS) {
    return null;
  }
  return { nonce: claims.nonce, exp: claims.exp };
}

/**
 * Browser callback for GitHub App setup/installation redirects.
 * Verifies authenticated workspace owner session, HMAC-signed CSRF state,
 * `installation_id`, and (when configured) GitHub user installation entitlement,
 * then invokes `github.installation.connect` with a deterministic retry key.
 */
export function createGitHubAppCallbackHandler(
  runtime: Pick<ActionRuntime, "execute">,
  configuration: z.input<typeof GitHubAppCallbackConfig>,
  nowProvider: () => number = () => Date.now(),
  oauth?: GitHubAppCallbackOAuthVerifier,
) {
  const config = GitHubAppCallbackConfig.parse(configuration);
  const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  };
  return async (request: Request, principal: Principal): Promise<Response> => {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers });
    }
    if (
      principal.organizationId !== config.organizationId ||
      principal.actor.kind !== "user" ||
      !principal.permissions.includes("github:configure")
    ) {
      return new Response("Only a workspace owner may connect the GitHub App", {
        status: 403,
        headers,
      });
    }
    const url = new URL(request.url);
    const verified = verifyGitHubAppState({
      secret: config.secret,
      organizationId: config.organizationId,
      userId: principal.actor.id,
      state: url.searchParams.get("state"),
      nowMs: nowProvider(),
    });
    if (!verified) {
      return new Response(
        "Invalid or expired GitHub App installation state. Start the connection again.",
        { status: 403, headers },
      );
    }
    const setupAction = url.searchParams.get("setup_action");
    const rawInstallationId = url.searchParams.get("installation_id");
    if (setupAction === "request" && !rawInstallationId) {
      return Response.json(
        {
          ok: true,
          pendingApproval: true,
          message: "GitHub App installation is awaiting approval on GitHub.",
        },
        { status: 202, headers },
      );
    }
    const installationId = GitHubInstallationId.safeParse(rawInstallationId);
    if (!installationId.success) {
      return new Response("A valid GitHub installation_id is required", {
        status: 400,
        headers,
      });
    }
    const code = url.searchParams.get("code");
    if (!oauth) {
      return new Response(
        "GitHub App OAuth verification is not configured on this server",
        { status: 503, headers },
      );
    }
    if (code) {
      try {
        const exchanged = await oauth.exchangeUserOAuthCode({
          code,
          ...(oauth.redirectUri ? { redirectUri: oauth.redirectUri } : {}),
        });
        const allowed = await oauth.verifyUserInstallationAccess({
          userAccessToken: exchanged.accessToken,
          githubInstallationId: installationId.data,
        });
        if (!allowed) {
          return new Response(
            "You do not have access to this GitHub App installation",
            { status: 403, headers },
          );
        }
      } catch {
        return new Response(
          "Unable to verify GitHub App installation access",
          { status: 403, headers },
        );
      }
    } else {
      let alreadyConnected = false;
      if (setupAction === "update") {
        try {
          const list = z
            .array(z.object({ githubInstallationId: z.string() }))
            .parse(await runtime.execute("github.installation.list", {}, principal));
          alreadyConnected = list.some(
            (item) => item.githubInstallationId === installationId.data,
          );
        } catch {
          alreadyConnected = false;
        }
      }
      if (!alreadyConnected) {
        return new Response(
          "GitHub authorization code is required to verify installation access",
          { status: 403, headers },
        );
      }
    }

    const retryKey = `github:app:${installationId.data}:${createHash("sha256").update(verified.nonce).digest("hex").slice(0, 32)}`;
    const entitlementProof = config.entitlementSecret
      ? signGitHubInstallationEntitlementProof({
          secret: config.entitlementSecret,
          organizationId: config.organizationId,
          userId: principal.actor.id,
          githubInstallationId: installationId.data,
          nonce: verified.nonce,
          iat: verified.iat,
          exp: verified.exp,
        })
      : undefined;

    try {
      await runtime.execute(
        "github.installation.connect",
        {
          githubInstallationId: installationId.data,
          ...(setupAction === "install" || setupAction === "update"
            ? { setupAction }
            : {}),
          ...(entitlementProof ? { entitlementProof } : {}),
        },
        principal,
        retryKey,
      );
      const destination = new URL(
        sanitizeGitHubReturnPath(verified.returnTo),
        config.baseURL,
      ).toString();
      return new Response(null, {
        status: 303,
        headers: {
          ...headers,
          Location: destination,
        },
      });
    } catch (error) {
      if (error instanceof ActionError) {
        const status = {
          NOT_FOUND: 404,
          FORBIDDEN: 403,
          CONFLICT: 409,
          INVALID_INPUT: 400,
        }[error.code];
        const message =
          error.code === "FORBIDDEN"
            ? "Only a workspace owner may connect the GitHub App"
            : error.code === "CONFLICT"
              ? "GitHub App installation changed; retry connecting"
              : error.message;
        return new Response(message, { status, headers });
      }
      return new Response(
        "GitHub App connection could not be completed. Return to GitHub settings and try again.",
        { status: 503, headers },
      );
    }
  };
}
