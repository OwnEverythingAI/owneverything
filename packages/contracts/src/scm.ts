import { z } from "zod";
import { definePort } from "./ports.ts";

export const ScmRepositoryRef = z.strictObject({
  owner: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
});
export type ScmRepositoryRef = z.infer<typeof ScmRepositoryRef>;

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
}

export const ScmClientPort = definePort<ScmClient>(
  "scm.client",
  "experimental",
);
