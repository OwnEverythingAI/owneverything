import { z } from "zod";
import { Actor } from "./entities.ts";
import { definePort } from "./ports.ts";
import {
  ScmInstallationRepository,
  ScmPullRequestSummary,
  type ScmClient,
} from "./scm.ts";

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
    installationId: z.uuid().nullable().default(null),
    externalId: z.string().nullable().default(null),
    installationAvailable: z.boolean().default(true),
    workspaceSelected: z.boolean().default(true),
    version: z.number().int().positive(),
  })
  .strip();
export type GitHubRepository = z.infer<typeof GitHubRepository>;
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
    checksConclusion: z.string().nullable().default(null),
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

export const GitHubInstallationId = z.string().regex(/^\d{1,20}$/);
export const GitHubInstallationAccountType = z.enum(["Organization", "User"]);
export const GitHubRepositorySelection = z.enum(["all", "selected"]);
export const GitHubInstallationChange = z.enum([
  "connected",
  "repositories_selected",
  "disconnected",
  "suspended",
  "unsuspended",
  "updated",
]);

export const GitHubInstallation = z
  .object({
    id: z.uuid(),
    githubInstallationId: GitHubInstallationId,
    accountLogin: z.string().nullable(),
    accountType: GitHubInstallationAccountType.nullable(),
    repositorySelection: GitHubRepositorySelection,
    syncPrsEnabled: z.boolean().default(true),
    suspendedAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    version: z.number().int().positive(),
  })
  .strip();
export type GitHubInstallation = z.infer<typeof GitHubInstallation>;

export const ConnectGitHubInstallation = z.strictObject({
  githubInstallationId: GitHubInstallationId,
  accountLogin: GitHubLogin.nullable().optional(),
  accountType: GitHubInstallationAccountType.nullable().optional(),
  repositorySelection: GitHubRepositorySelection.default("selected"),
  syncPrsEnabled: z.boolean().optional(),
  expectedVersion: z.number().int().positive().optional(),
  setupAction: z.enum(["install", "update"]).optional(),
  entitlementProof: z.string().min(1).max(4096).optional(),
});
export type ConnectGitHubInstallation = z.infer<typeof ConnectGitHubInstallation>;

export const ListGitHubInstallations = z.strictObject({});
export type ListGitHubInstallations = z.infer<typeof ListGitHubInstallations>;

export const DiscoverGitHubInstallationRepositories = z.strictObject({
  id: z.uuid(),
  cursor: z.string().regex(/^\d{1,9}$/).optional(),
  limit: z.number().int().min(1).max(100).default(100),
});
export type DiscoverGitHubInstallationRepositories = z.infer<
  typeof DiscoverGitHubInstallationRepositories
>;

export const DiscoverGitHubInstallationRepositoriesResult = z.strictObject({
  installationId: z.uuid(),
  repositories: z.array(ScmInstallationRepository),
  nextCursor: z.string().nullable(),
  totalCount: z.number().int().nonnegative(),
});
export type DiscoverGitHubInstallationRepositoriesResult = z.infer<
  typeof DiscoverGitHubInstallationRepositoriesResult
>;

export const SetGitHubInstallationSync = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  syncPrsEnabled: z.boolean(),
});
export type SetGitHubInstallationSync = z.infer<
  typeof SetGitHubInstallationSync
>;

export const SelectGitHubInstallationRepositories = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  repositorySelection: GitHubRepositorySelection.optional(),
  externalIds: z.array(z.string().trim().min(1).max(200)).max(2000).optional(),
  addRepositoryIds: z.array(z.string().trim().min(1).max(200)).max(2000).optional(),
  removeRepositoryIds: z.array(z.string().trim().min(1).max(200)).max(2000).optional(),
  autoLink: z.boolean().default(true),
});
export type SelectGitHubInstallationRepositories = z.infer<
  typeof SelectGitHubInstallationRepositories
>;

export const SelectGitHubInstallationRepositoriesResult = z.strictObject({
  installation: GitHubInstallation,
  repositories: z.array(GitHubRepository),
});
export type SelectGitHubInstallationRepositoriesResult = z.infer<
  typeof SelectGitHubInstallationRepositoriesResult
>;

export const DisconnectGitHubInstallation = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export type DisconnectGitHubInstallation = z.infer<
  typeof DisconnectGitHubInstallation
>;

export const SyncGitHubPullRequests = z.strictObject({
  repositoryId: z.uuid(),
  headRef: ref,
  expectedVersion: z.number().int().positive().optional(),
});
export type SyncGitHubPullRequests = z.infer<typeof SyncGitHubPullRequests>;

export const SyncGitHubPullRequestsResult = z.strictObject({
  repositoryId: z.uuid(),
  headRef: ref,
  pullRequests: z.array(ScmPullRequestSummary),
  syncedCount: z.number().int().nonnegative(),
});
export type SyncGitHubPullRequestsResult = z.infer<
  typeof SyncGitHubPullRequestsResult
>;

export const GitHubInstallationWebhookRepository = z.strictObject({
  externalId: GitHubInstallationId,
  owner: GitHubLogin,
  name: GitHubRepositoryName,
  fullName: z.string().trim().min(3).max(202),
});
export type GitHubInstallationWebhookRepository = z.infer<
  typeof GitHubInstallationWebhookRepository
>;

export const GitHubInstallationEventInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("installation"),
    action: z.enum([
      "created",
      "deleted",
      "suspend",
      "unsuspend",
      "new_permissions_accepted",
    ]),
    githubInstallationId: GitHubInstallationId,
    accountLogin: GitHubLogin.nullable(),
    accountType: GitHubInstallationAccountType.nullable(),
    repositorySelection: GitHubRepositorySelection.nullable(),
    suspendedAt: timestamp.nullable(),
  }),
  z.strictObject({
    kind: z.literal("installation_repositories"),
    action: z.enum(["added", "removed"]),
    githubInstallationId: GitHubInstallationId,
    repositorySelection: GitHubRepositorySelection.nullable(),
    repositoriesAdded: z.array(GitHubInstallationWebhookRepository).max(500),
    repositoriesRemoved: z.array(GitHubInstallationWebhookRepository).max(500),
  }),
]);
export type GitHubInstallationEventInput = z.infer<
  typeof GitHubInstallationEventInput
>;

export const IngestGitHubInstallationEvent = z.strictObject({
  deliveryId: GitHubDeliveryId,
  event: GitHubInstallationEventInput,
});
export type IngestGitHubInstallationEvent = z.infer<
  typeof IngestGitHubInstallationEvent
>;

export const IngestGitHubInstallationResult = z.strictObject({
  installationId: z.uuid().nullable(),
  applied: z.boolean(),
  change: GitHubInstallationChange.nullable(),
});
export type IngestGitHubInstallationResult = z.infer<
  typeof IngestGitHubInstallationResult
>;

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
