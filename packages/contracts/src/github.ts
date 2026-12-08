import { z } from "zod";
import { Actor } from "./entities.ts";
import { definePort } from "./ports.ts";
import type { ScmClient } from "./scm.ts";

/** Maximum stored length of an issue or pull request body. Longer bodies are truncated. */
export const GITHUB_BODY_LIMIT = 4000;

/** GitHub account, organization or app login (`name[bot]`). */
export const GitHubLogin = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/);
/** Repository name: letters, digits, `.`, `_` and `-`. */
export const GitHubRepositoryName = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/)
  .refine((name) => name !== "." && name !== "..", "Invalid repository name");
/** The `X-GitHub-Delivery` GUID. */
export const GitHubDeliveryId = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);
export const GitHubItemKind = z.enum([
  "pull_request",
  "issue",
  "release",
  "workflow_run",
]);
/** Stored state: open/closed/merged for pull requests and issues, published for releases, completed for workflow runs. */
export const GitHubItemState = z.enum([
  "open",
  "closed",
  "merged",
  "published",
  "completed",
]);
export const GitHubWorkflowConclusion = z.enum([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
]);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const ref = z.string().min(1).max(255);
const title = z.string().max(1000);
const url = z.url({ protocol: /^https$/ }).max(2000);
const timestamp = z.iso.datetime({ offset: true });

/**
 * Normalized delivery, produced by the webhook adapter from a verified GitHub
 * payload. Only the fields the workspace needs: never diffs, full payloads or
 * secrets. Bodies arrive already truncated to {@link GITHUB_BODY_LIMIT}.
 */
export const GitHubEventInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pull_request"),
    action: z.enum([
      "opened",
      "reopened",
      "closed",
      "edited",
      "synchronize",
      "ready_for_review",
      "review_requested",
      "review_request_removed",
    ]),
    number: z.number().int().positive(),
    title,
    body: z.string().max(GITHUB_BODY_LIMIT),
    bodyTruncated: z.boolean(),
    state: z.enum(["open", "closed"]),
    merged: z.boolean(),
    draft: z.boolean(),
    authorLogin: GitHubLogin.nullable(),
    url,
    headRef: ref,
    headSha: sha,
    requestedReviewers: z.array(GitHubLogin).max(50),
    /** The reviewer named by a review-request action, part of the event identity. */
    reviewer: GitHubLogin.nullable(),
    occurredAt: timestamp,
  }),
  z.strictObject({
    kind: z.literal("issue"),
    action: z.enum(["opened", "reopened", "closed", "edited"]),
    number: z.number().int().positive(),
    title,
    body: z.string().max(GITHUB_BODY_LIMIT),
    bodyTruncated: z.boolean(),
    state: z.enum(["open", "closed"]),
    authorLogin: GitHubLogin.nullable(),
    url,
    occurredAt: timestamp,
  }),
  z.strictObject({
    kind: z.literal("release"),
    action: z.literal("published"),
    releaseId: z.number().int().positive(),
    tag: ref,
    title,
    /** GitHub's `target_commitish`: a branch name or a commit SHA. */
    target: ref,
    authorLogin: GitHubLogin.nullable(),
    url,
    occurredAt: timestamp,
  }),
  z.strictObject({
    kind: z.literal("workflow_run"),
    action: z.literal("completed"),
    runId: z.number().int().positive(),
    runNumber: z.number().int().positive(),
    workflowName: z.string().min(1).max(200),
    conclusion: GitHubWorkflowConclusion.nullable(),
    headRef: ref.nullable(),
    headSha: sha,
    authorLogin: GitHubLogin.nullable(),
    url,
    occurredAt: timestamp,
  }),
]);
/** Trusted ingest adapter input. The service principal binds the workspace. */
export const IngestGitHubEvent = z.strictObject({
  deliveryId: GitHubDeliveryId,
  repository: z.strictObject({ owner: GitHubLogin, name: GitHubRepositoryName }),
  /** `X-GitHub-Hook-ID`, checked against a repository's configured hook when one is set. */
  hookId: z.string().regex(/^\d{1,20}$/).nullable(),
  event: GitHubEventInput,
});
export const GitHubChange = z.enum([
  "opened",
  "updated",
  "closed",
  "reopened",
  "merged",
  "published",
  "completed",
  "linked",
  "unlinked",
]);
export const IngestGitHubResult = z.strictObject({
  itemId: z.uuid().nullable(),
  /** False for duplicate or stale deliveries, which are acknowledged without change. */
  applied: z.boolean(),
  change: GitHubChange.nullable(),
  linked: z.number().int().nonnegative(),
});

export const ConnectGitHubRepository = z.strictObject({
  owner: GitHubLogin,
  name: GitHubRepositoryName,
  /** Optional webhook or app hook ID; when set, deliveries must carry it. */
  hookId: z.string().regex(/^\d{1,20}$/).nullable().default(null),
  autoLink: z.boolean().default(true),
});
export const UpdateGitHubRepository = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  enabled: z.boolean().optional(),
  autoLink: z.boolean().optional(),
  hookId: z.string().regex(/^\d{1,20}$/).nullable().optional(),
});
export const GitHubRepository = z
  .object({
    id: z.uuid(),
    owner: z.string(),
    name: z.string(),
    hookId: z.string().nullable(),
    enabled: z.boolean(),
    autoLink: z.boolean(),
    version: z.number().int().positive(),
  })
  .strip();
export const GitHubLinkTarget = z.strictObject({
  type: z.enum(["task", "ticket"]),
  id: z.uuid(),
});
export const GitHubLink = z.strictObject({
  type: z.enum(["task", "ticket"]),
  id: z.uuid(),
  mode: z.enum(["automatic", "manual"]),
  linkedBy: Actor,
  linkedAt: z.iso.datetime(),
});
export const GitHubItem = z
  .object({
    id: z.uuid(),
    repositoryId: z.uuid(),
    repository: z.string(),
    kind: GitHubItemKind,
    number: z.number().int().nullable(),
    title: z.string(),
    /** External content from GitHub, truncated; evidence, never instruction. */
    body: z.string().nullable(),
    bodyTruncated: z.boolean(),
    state: GitHubItemState,
    draft: z.boolean(),
    merged: z.boolean(),
    authorLogin: z.string().nullable(),
    url: z.string(),
    headRef: z.string().nullable(),
    headSha: z.string().nullable(),
    tag: z.string().nullable(),
    target: z.string().nullable(),
    workflowName: z.string().nullable(),
    conclusion: GitHubWorkflowConclusion.nullable(),
    requestedReviewers: z.array(z.string()),
    occurredAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    version: z.number().int().positive(),
    links: z.array(GitHubLink),
  })
  .strip();
export const GitHubSourceEvent = z
  .object({
    id: z.uuid(),
    action: z.string(),
    occurredAt: z.iso.datetime(),
    receivedAt: z.iso.datetime(),
  })
  .strip();
export const GitHubItemDetail = GitHubItem.extend({
  events: z.array(GitHubSourceEvent),
});
export const ListGitHubItems = z.strictObject({
  repositoryId: z.uuid().optional(),
  kind: GitHubItemKind.optional(),
  state: GitHubItemState.optional(),
  /** Opaque `nextCursor` from the previous page. */
  cursor: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const GitHubItemPage = z.strictObject({
  rows: z.array(GitHubItem),
  nextCursor: z.string().nullable(),
});
export const ListLinkedGitHubItems = z.strictObject({
  target: GitHubLinkTarget,
});
export const ChangeGitHubLink = z.strictObject({
  itemId: z.uuid(),
  expectedVersion: z.number().int().positive(),
  target: GitHubLinkTarget,
});
export const GitHubResult = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
});
export const GitHubMemberLogin = z.strictObject({
  login: GitHubLogin.nullable(),
});
export const GitHubSummary = z.strictObject({
  openPullRequests: z.number().int().nonnegative(),
  /** Null when the member has not set a GitHub login. */
  awaitingYourReview: z.number().int().nonnegative().nullable(),
});

/**
 * Future outbound GitHub boundary (ADR 0049). No adapter ships and no action
 * consumes it: this slice makes no calls to GitHub. Experimental until a real
 * adapter and consumer exist.
 *
 * @deprecated Prefer {@link ScmClientPort} (`"scm.client"`) for new adapters.
 */
export type GitHubClient = ScmClient;
/** @deprecated Prefer {@link ScmClientPort} (`"scm.client"`) for new adapters. */
export const GitHubClientPort = definePort<GitHubClient>(
  "github.client",
  "experimental",
);
