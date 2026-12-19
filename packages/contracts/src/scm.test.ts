import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  ConnectGitHubInstallation,
  DisconnectGitHubInstallation,
  DiscoverGitHubInstallationRepositories,
  GitHubInstallation,
  GitHubRepository,
  IngestGitHubInstallationEvent,
  ScmClientPort,
  ScmInstallationRepository,
  ScmPullRequestSummary,
  SelectGitHubInstallationRepositories,
  SetGitHubInstallationSync,
  SyncGitHubPullRequests,
  type ScmClient,
} from "./index.ts";

test("ScmClient preserves backward-compatible comment and validates installation/PR summaries", async () => {
  const repo = ScmInstallationRepository.parse({
    externalId: "42",
    owner: "acme",
    name: "app",
    fullName: "acme/app",
    defaultBranch: "main",
    isPrivate: true,
    cloneUrlHttps: "https://github.com/acme/app.git",
  });
  assert.equal(repo.fullName, "acme/app");

  const pr = ScmPullRequestSummary.parse({
    number: 17,
    title: "Fix multi-repo sync",
    state: "open",
    draft: false,
    headRef: "feat/sync",
    headSha: "a".repeat(40),
    url: "https://github.com/acme/app/pull/17",
    checksConclusion: "success",
  });
  assert.equal(pr.number, 17);

  assert.throws(() =>
    ScmInstallationRepository.parse({
      externalId: "42",
      owner: "acme",
      name: "app",
      fullName: "acme/app",
      defaultBranch: null,
      isPrivate: false,
      cloneUrlHttps: "http://github.com/acme/app.git",
    }),
  );

  const client: ScmClient = {
    async comment() {
      return { url: "https://github.com/acme/app/pull/17#issuecomment-1" };
    },
    async listInstallationRepositories() {
      return [repo];
    },
    async listPullRequestsByBranch() {
      return [pr];
    },
  };
  assert.equal(ScmClientPort.key, "scm.client");
  assert.equal(
    (
      await client.comment({
        organizationId: "org-1",
        repository: { owner: "acme", name: "app" },
        number: 17,
        body: "Looks good",
        idempotencyKey: "k1",
      })
    ).url,
    "https://github.com/acme/app/pull/17#issuecomment-1",
  );
  assert.equal(
    (await client.listInstallationRepositories?.({ organizationId: "org-1", installationId: "99" }))
      ?.length,
    1,
  );
  assert.equal(
    (
      await client.listPullRequestsByBranch?.({
        organizationId: "org-1",
        installationId: "99",
        repository: { owner: "acme", name: "app" },
        headRef: "feat/sync",
      })
    )?.[0]?.checksConclusion,
    "success",
  );
});

test("GitHub installation & sync contract schemas validate cleanly and preserve GitHubRepository compat", () => {
  const legacyRepo = GitHubRepository.parse({
    id: randomUUID(),
    owner: "acme",
    name: "app",
    hookId: null,
    enabled: true,
    autoLink: true,
    version: 1,
  });
  assert.equal(legacyRepo.installationId, null);
  assert.equal(legacyRepo.externalId, null);

  const installationId = randomUUID();
  const installation = GitHubInstallation.parse({
    id: installationId,
    githubInstallationId: "987654",
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    createdAt: "2026-12-19T12:00:00Z",
    updatedAt: "2026-12-19T12:00:00Z",
    version: 1,
  });
  assert.equal(installation.githubInstallationId, "987654");

  const connect = ConnectGitHubInstallation.parse({
    githubInstallationId: "987654",
  });
  assert.equal(connect.repositorySelection, "selected");

  const select = SelectGitHubInstallationRepositories.parse({
    id: installationId,
    expectedVersion: 1,
    addRepositoryIds: ["101", "102"],
    removeRepositoryIds: ["103"],
  });
  assert.equal(select.autoLink, true);
  assert.equal(select.addRepositoryIds?.length, 2);

  const discover = DiscoverGitHubInstallationRepositories.parse({
    id: installationId,
    cursor: "100",
    limit: 50,
  });
  assert.equal(discover.cursor, "100");

  const setSync = SetGitHubInstallationSync.parse({
    id: installationId,
    expectedVersion: 1,
    syncPrsEnabled: false,
  });
  assert.equal(setSync.syncPrsEnabled, false);

  const disconnect = DisconnectGitHubInstallation.parse({
    id: installationId,
    expectedVersion: 2,
  });
  assert.equal(disconnect.expectedVersion, 2);

  const sync = SyncGitHubPullRequests.parse({
    repositoryId: legacyRepo.id,
    headRef: "feat/sync",
  });
  assert.equal(sync.headRef, "feat/sync");

  const webhook = IngestGitHubInstallationEvent.parse({
    deliveryId: randomUUID(),
    event: {
      kind: "installation_repositories",
      action: "added",
      githubInstallationId: "987654",
      repositorySelection: "selected",
      repositoriesAdded: [
        {
          externalId: "101",
          owner: "acme",
          name: "app",
          fullName: "acme/app",
        },
      ],
      repositoriesRemoved: [],
    },
  });
  assert.equal(webhook.event.kind, "installation_repositories");
});
