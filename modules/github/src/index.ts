import {
  defineEvent,
  GitHubChange,
  GitHubInstallationChange,
  GitHubInstallationId,
  GitHubItemKind,
  GitHubItemState,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

/** The only actor that may call `github.event.ingest` or `github.installation.webhook`. No browser role can hold it. */
export const GITHUB_EVENT_SERVICE = "github.events";

/** Metadata only: never titles, bodies, branch names, logins or URLs. */
export const GitHubItemChanged = defineEvent(
  "github.item.changed",
  z.strictObject({
    id: z.uuid(),
    repositoryId: z.uuid(),
    kind: GitHubItemKind,
    version: z.number().int().positive(),
    state: GitHubItemState,
    change: GitHubChange,
  }),
);
/**
 * Once per merged pull request and linked task, whichever happens last. An
 * automation (ADR 0043) can map `taskId` and `taskVersion` onto a task update.
 */
export const GitHubPullRequestMerged = defineEvent(
  "github.pull_request.merged",
  z.strictObject({
    pullRequestId: z.uuid(),
    repositoryId: z.uuid(),
    number: z.number().int().positive(),
    taskId: z.uuid(),
    /** The task's version when the event was written; use it as the expected version. */
    taskVersion: z.number().int().positive(),
  }),
);
export const GitHubRepositoryChanged = defineEvent(
  "github.repository.changed",
  z.strictObject({
    id: z.uuid(),
    version: z.number().int().positive(),
    enabled: z.boolean(),
  }),
);
/** Metadata only: never installation tokens, private keys, or account logins. */
export const GitHubInstallationChanged = defineEvent(
  "github.installation.changed",
  z.strictObject({
    id: z.uuid(),
    githubInstallationId: GitHubInstallationId,
    version: z.number().int().positive(),
    change: GitHubInstallationChange,
  }),
);
export const events = [
  GitHubItemChanged,
  GitHubPullRequestMerged,
  GitHubRepositoryChanged,
  GitHubInstallationChanged,
];
export const manifest: PluginManifest = {
  name: "github",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Signed GitHub webhook intake: pull requests, issues, releases and workflow runs linked to tasks and tickets.",
  entities: [],
  permissions: [
    "github:read",
    "github:write",
    "github:configure",
    "github:ingest",
  ],
  actions: [
    "github.repository.connect",
    "github.repository.update",
    "github.repository.list",
    "github.installation.connect",
    "github.installation.list",
    "github.installation.discover",
    "github.installation.setSync",
    "github.installation.selectRepositories",
    "github.installation.disconnect",
    "github.installation.syncPrs",
    "github.installation.webhook",
    "github.event.ingest",
    "github.item.list",
    "github.item.get",
    "github.item.linked",
    "github.item.summary",
    "github.link.add",
    "github.link.remove",
    "github.login.get",
    "github.login.set",
  ],
  publishes: [
    GitHubItemChanged.type,
    GitHubPullRequestMerged.type,
    GitHubRepositoryChanged.type,
    GitHubInstallationChanged.type,
  ],
  subscribes: [],
};
