import { z } from "zod";
import { definePort } from "./ports.ts";

export const ScmRepositoryRef = z.strictObject({
  owner: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
});
export type ScmRepositoryRef = z.infer<typeof ScmRepositoryRef>;

export const ScmInstallationRepository = z.strictObject({
  externalId: z.string().trim().min(1).max(200),
  owner: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  fullName: z.string().trim().min(1).max(401),
  defaultBranch: z.string().trim().min(1).max(255).nullable(),
  isPrivate: z.boolean(),
  cloneUrlHttps: z.url({ protocol: /^https$/ }).max(2000),
});
export type ScmInstallationRepository = Readonly<
  z.infer<typeof ScmInstallationRepository>
>;

export const ScmPullRequestSummary = z.strictObject({
  number: z.number().int().positive(),
  title: z.string().max(1000),
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  headRef: z.string().trim().min(1).max(255),
  headSha: z.string().trim().min(1).max(200),
  url: z.url({ protocol: /^https$/ }).max(2000),
  checksConclusion: z.string().trim().min(1).max(100).nullable(),
});
export type ScmPullRequestSummary = Readonly<
  z.infer<typeof ScmPullRequestSummary>
>;

/**
 * Domain-shaped source-control client boundary (GitHub, GitLab, Gitea, etc.)
 * introduced behind ADR 0023. Adapters run outside database transactions.
 */
export interface ScmClient {
  /** Post one comment on a pull request or issue; idempotent per key. */
  comment(input: {
    organizationId: string;
    repository: { owner: string; name: string };
    number: number;
    body: string;
    idempotencyKey: string;
  }): Promise<{ url: string }>;

  listInstallationRepositories?(input: {
    organizationId: string;
    installationId: string;
  }): Promise<readonly ScmInstallationRepository[]>;

  listPullRequestsByBranch?(input: {
    organizationId: string;
    installationId: string;
    repository: ScmRepositoryRef;
    headRef: string;
  }): Promise<readonly ScmPullRequestSummary[]>;
}

export const ScmClientPort = definePort<ScmClient>(
  "scm.client",
  "experimental",
);
