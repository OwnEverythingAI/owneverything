import { createSign } from "node:crypto";
import { z } from "zod";
import {
  GitHubClientPort,
  PLUGIN_API_VERSION,
  ScmClientPort,
  type ScmClient,
  type ScmInstallationRepository,
  type ScmPullRequestSummary,
  type ScmRepositoryRef,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";

const MAX_PAGES = 100;
const MAX_TOKEN_CACHE_ENTRIES = 500;
const TOKEN_REFRESH_SKEW_MS = 60_000;

export const GitHubAppClientConfig = z.strictObject({
  appId: z.string().trim().min(1).max(64),
  privateKey: z.string().min(64),
  appSlug: z.string().trim().min(1).max(120),
  clientId: z.string().trim().min(1).max(200).optional(),
  clientSecret: z.string().trim().min(1).max(500).optional(),
  apiBaseUrl: z.url({ protocol: /^https$/ }).default("https://api.github.com"),
  webBaseUrl: z.url({ protocol: /^https$/ }).default("https://github.com"),
});
export type GitHubAppClientConfigInput = z.input<typeof GitHubAppClientConfig>;

export interface GitHubAppClientDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

export interface GitHubAppClient extends ScmClient {
  verifyUserInstallationAccess(input: {
    userAccessToken: string;
    githubInstallationId: string;
  }): Promise<boolean>;
  exchangeUserOAuthCode(input: {
    code: string;
    redirectUri?: string;
  }): Promise<{ accessToken: string }>;
}

function normalizePem(raw: string): string {
  return raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function signGitHubAppJwt(
  appId: string,
  privateKey: string,
  nowMs: number = Date.now(),
): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64UrlJson({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: appId,
  });
  const signingInput = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput, "utf8");
  const signature = signer.sign(normalizePem(privateKey), "base64url");
  return `${signingInput}.${signature}`;
}

export function parseNextLinkHeader(
  header: string | null,
  expectedOrigin: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="([^"]+)"/i.exec(part);
    if (!match) continue;
    const rels = match[2]!.split(/\s+/);
    if (!rels.includes("next")) continue;
    try {
      const nextUrl = new URL(match[1]!);
      if (nextUrl.origin !== expectedOrigin) return null;
      return nextUrl.toString();
    } catch {
      return null;
    }
  }
  return null;
}

function aggregateChecksConclusion(
  runs: readonly { status?: string | null; conclusion?: string | null }[],
): string | null {
  if (runs.length === 0) return null;
  if (runs.some((r) => r.status !== "completed")) return "pending";
  const conclusions = runs
    .map((r) => r.conclusion ?? null)
    .filter((c): c is string => c !== null);
  if (conclusions.length === 0) return "neutral";
  if (
    conclusions.some((c) =>
      ["failure", "timed_out", "action_required", "startup_failure"].includes(
        c,
      ),
    )
  ) {
    return "failure";
  }
  if (conclusions.some((c) => c === "cancelled")) return "cancelled";
  if (conclusions.some((c) => c === "success")) return "success";
  if (conclusions.some((c) => c === "neutral")) return "neutral";
  return conclusions[0] ?? null;
}

export function createGitHubAppClient(
  configuration: GitHubAppClientConfigInput,
  deps: GitHubAppClientDeps = {},
): GitHubAppClient {
  const config = GitHubAppClientConfig.parse(configuration);
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const nowFn = deps.now ?? (() => Date.now());
  const apiOrigin = new URL(config.apiBaseUrl).origin;
  const apiBase = config.apiBaseUrl.replace(/\/+$/, "");
  const webBase = config.webBaseUrl.replace(/\/+$/, "");

  const tokenCache = new Map<string, { token: string; expiresAtMs: number }>();
  const inflightTokens = new Map<string, Promise<string>>();

  function pruneTokenCache(nowMs: number) {
    for (const [key, entry] of tokenCache) {
      if (entry.expiresAtMs - nowMs <= TOKEN_REFRESH_SKEW_MS) {
        tokenCache.delete(key);
      }
    }
    while (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldest = tokenCache.keys().next().value;
      if (!oldest) break;
      tokenCache.delete(oldest);
    }
  }

  async function githubJson<T>(
    url: string,
    token: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ data: T; linkHeader: string | null }> {
    const response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "OwnEverything-GitHubApp",
        ...(init.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (!response.ok) {
      throw new Error(`GitHub API request failed (${response.status})`);
    }
    const data = (await response.json()) as T;
    return { data, linkHeader: response.headers.get("link") };
  }

  async function getInstallationToken(installationId: string): Promise<string> {
    if (!/^\d{1,20}$/.test(installationId)) {
      throw new Error("Invalid GitHub installation ID");
    }
    const nowMs = nowFn();
    const cached = tokenCache.get(installationId);
    if (cached && cached.expiresAtMs - nowMs > TOKEN_REFRESH_SKEW_MS) {
      return cached.token;
    }
    const existing = inflightTokens.get(installationId);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const jwt = signGitHubAppJwt(config.appId, config.privateKey, nowFn());
        const { data } = await githubJson<{
          token: string;
          expires_at?: string;
        }>(`${apiBase}/app/installations/${installationId}/access_tokens`, jwt, {
          method: "POST",
        });
        if (!data?.token || typeof data.token !== "string") {
          throw new Error("GitHub API returned no installation token");
        }
        const parsedExpiry = data.expires_at ? Date.parse(data.expires_at) : NaN;
        const expiresAtMs = Number.isFinite(parsedExpiry)
          ? parsedExpiry
          : nowFn() + 55 * 60_000;
        pruneTokenCache(nowFn());
        tokenCache.set(installationId, { token: data.token, expiresAtMs });
        return data.token;
      } finally {
        inflightTokens.delete(installationId);
      }
    })();

    inflightTokens.set(installationId, promise);
    return promise;
  }

  return {
    async comment(input) {
      const jwt = signGitHubAppJwt(config.appId, config.privateKey, nowFn());
      const owner = encodeURIComponent(input.repository.owner);
      const repo = encodeURIComponent(input.repository.name);
      const { data: inst } = await githubJson<{ id: number }>(
        `${apiBase}/repos/${owner}/${repo}/installation`,
        jwt,
      );
      const token = await getInstallationToken(String(inst.id));
      const { data: created } = await githubJson<{ html_url: string }>(
        `${apiBase}/repos/${owner}/${repo}/issues/${input.number}/comments`,
        token,
        { method: "POST", body: { body: input.body } },
      );
      return { url: created.html_url };
    },

    async listInstallationRepositories(input): Promise<readonly ScmInstallationRepository[]> {
      const token = await getInstallationToken(input.installationId);
      const results: ScmInstallationRepository[] = [];
      let nextUrl: string | null =
        `${apiBase}/installation/repositories?per_page=100&page=1`;
      let pageCount = 0;

      while (nextUrl && pageCount < MAX_PAGES) {
        pageCount++;
        const { data, linkHeader } = await githubJson<{
          repositories?: {
            id: number;
            name: string;
            full_name: string;
            default_branch?: string | null;
            private?: boolean;
            clone_url: string;
            owner: { login: string };
          }[];
        }>(nextUrl, token);

        for (const r of data.repositories ?? []) {
          results.push({
            externalId: String(r.id),
            owner: r.owner.login,
            name: r.name,
            fullName: r.full_name,
            defaultBranch: r.default_branch ?? null,
            isPrivate: Boolean(r.private),
            cloneUrlHttps: r.clone_url,
          });
        }
        nextUrl = parseNextLinkHeader(linkHeader, apiOrigin);
      }

      return results;
    },

    async listPullRequestsByBranch(input: {
      organizationId: string;
      installationId: string;
      repository: ScmRepositoryRef;
      headRef: string;
    }): Promise<readonly ScmPullRequestSummary[]> {
      const token = await getInstallationToken(input.installationId);
      const owner = encodeURIComponent(input.repository.owner);
      const repo = encodeURIComponent(input.repository.name);
      const headFilter = input.headRef.includes(":")
        ? input.headRef
        : `${input.repository.owner}:${input.headRef}`;
      const { data: pulls } = await githubJson<
        {
          number: number;
          title: string;
          state: "open" | "closed";
          merged_at?: string | null;
          draft?: boolean;
          html_url: string;
          head: { ref: string; sha: string };
        }[]
      >(
        `${apiBase}/repos/${owner}/${repo}/pulls?state=all&head=${encodeURIComponent(headFilter)}&per_page=30`,
        token,
      );

      const summaries: ScmPullRequestSummary[] = [];
      for (const pr of pulls) {
        let checksConclusion: string | null = null;
        try {
          const { data: checks } = await githubJson<{
            check_runs?: { status?: string | null; conclusion?: string | null }[];
          }>(
            `${apiBase}/repos/${owner}/${repo}/commits/${encodeURIComponent(pr.head.sha)}/check-runs?per_page=100`,
            token,
          );
          checksConclusion = aggregateChecksConclusion(checks.check_runs ?? []);
        } catch {
          checksConclusion = null;
        }
        summaries.push({
          number: pr.number,
          title: pr.title,
          state: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open",
          draft: Boolean(pr.draft),
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          url: pr.html_url,
          checksConclusion,
        });
      }
      return summaries;
    },

    async verifyUserInstallationAccess(input) {
      if (!/^\d{1,20}$/.test(input.githubInstallationId)) return false;
      if (!input.userAccessToken) return false;
      let nextUrl: string | null = `${apiBase}/user/installations?per_page=100&page=1`;
      let pageCount = 0;
      while (nextUrl && pageCount < MAX_PAGES) {
        pageCount++;
        const { data, linkHeader } = await githubJson<{
          installations?: { id: number }[];
        }>(nextUrl, input.userAccessToken);
        if (
          (data.installations ?? []).some(
            (inst) => String(inst.id) === input.githubInstallationId,
          )
        ) {
          return true;
        }
        nextUrl = parseNextLinkHeader(linkHeader, apiOrigin);
      }
      return false;
    },

    async exchangeUserOAuthCode(input) {
      if (!config.clientId || !config.clientSecret) {
        throw new Error("GitHub App OAuth client is not configured");
      }
      const params = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: input.code,
        ...(input.redirectUri ? { redirect_uri: input.redirectUri } : {}),
      });
      const response = await fetchImpl(`${webBase}/login/oauth/access_token`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "OwnEverything-GitHubApp",
        },
        body: params.toString(),
      });
      if (!response.ok) {
        throw new Error(`GitHub OAuth token exchange failed (${response.status})`);
      }
      const data = (await response.json()) as {
        access_token?: string;
        error?: string;
      };
      if (!data.access_token || typeof data.access_token !== "string") {
        throw new Error("GitHub OAuth token exchange did not return an access token");
      }
      return { accessToken: data.access_token };
    },
  };
}

export function githubAppPlugin(
  config?: GitHubAppClientConfigInput,
  deps?: GitHubAppClientDeps,
): ServerPlugin {
  const parsed = config ? GitHubAppClientConfig.parse(config) : undefined;
  return {
    manifest: {
      name: "github-app",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: [],
      provides: parsed ? [ScmClientPort.key, GitHubClientPort.key] : [],
    },
    install({ ports }) {
      if (!parsed) return;
      const client = createGitHubAppClient(parsed, deps);
      ports.provide("github-app", ScmClientPort, client);
      ports.provide("github-app", GitHubClientPort, client);
    },
  };
}
