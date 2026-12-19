import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import {
  GitHubClientPort,
  PLUGIN_API_VERSION,
  ScmClientPort,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
} from "@owneverything/core";
import {
  createGitHubAppClient,
  githubAppPlugin,
  parseNextLinkHeader,
  signGitHubAppJwt,
} from "./github-app-client.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

test("signGitHubAppJwt produces a valid RS256 JWT verifiable with the app public key", () => {
  const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
  const jwt = signGitHubAppJwt("98765", privateKey, nowMs);
  const [headerB64, payloadB64, sigB64] = jwt.split(".");
  assert.ok(headerB64 && payloadB64 && sigB64);

  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(payload.iss, "98765");
  assert.equal(payload.exp - payload.iat, 600);

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`, "utf8");
  assert.equal(verifier.verify(publicKey, sigB64, "base64url"), true);
});

test("parseNextLinkHeader refuses cross-origin pagination URLs", () => {
  assert.equal(
    parseNextLinkHeader(
      '<https://api.github.com/installation/repositories?page=2>; rel="next"',
      "https://api.github.com",
    ),
    "https://api.github.com/installation/repositories?page=2",
  );
  assert.equal(
    parseNextLinkHeader(
      '<https://evil.example/steal-token>; rel="next"',
      "https://api.github.com",
    ),
    null,
  );
});

test("GitHub App client exchanges tokens, paginates >100 repos, reads PR check-runs, comments, and verifies user entitlement", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  let tokenExchangeCount = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, method, auth });

    if (url === "https://api.github.com/app/installations/777001/access_tokens") {
      assert.equal(method, "POST");
      assert.ok(auth?.startsWith("Bearer eyJ"));
      tokenExchangeCount++;
      return Response.json({
        token: "ghs_install_token_secret",
        expires_at: "2026-12-19T13:00:00Z",
      });
    }
    if (url === "https://api.github.com/installation/repositories?per_page=100&page=1") {
      assert.equal(auth, "Bearer ghs_install_token_secret");
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        id: 1000 + i,
        name: `repo-${i}`,
        full_name: `acme/repo-${i}`,
        default_branch: "main",
        private: i % 2 === 0,
        clone_url: `https://github.com/acme/repo-${i}.git`,
        owner: { login: "acme" },
      }));
      return Response.json(
        { repositories: page1 },
        {
          headers: {
            Link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
          },
        },
      );
    }
    if (url === "https://api.github.com/installation/repositories?per_page=100&page=2") {
      assert.equal(auth, "Bearer ghs_install_token_secret");
      const page2 = Array.from({ length: 5 }, (_, i) => ({
        id: 1100 + i,
        name: `repo-${100 + i}`,
        full_name: `acme/repo-${100 + i}`,
        default_branch: "main",
        private: false,
        clone_url: `https://github.com/acme/repo-${100 + i}.git`,
        owner: { login: "acme" },
      }));
      return Response.json({ repositories: page2 });
    }
    if (
      url ===
      "https://api.github.com/repos/acme/repo-0/pulls?state=all&head=acme%3Afeat%2Fsync&per_page=30"
    ) {
      return Response.json([
        {
          number: 11,
          title: "Open PR",
          state: "open",
          merged_at: null,
          draft: false,
          html_url: "https://github.com/acme/repo-0/pull/11",
          head: { ref: "feat/sync", sha: "a".repeat(40) },
        },
        {
          number: 12,
          title: "Merged PR",
          state: "closed",
          merged_at: "2026-12-19T12:10:00Z",
          draft: false,
          html_url: "https://github.com/acme/repo-0/pull/12",
          head: { ref: "feat/sync", sha: "b".repeat(40) },
        },
      ]);
    }
    if (
      url ===
      `https://api.github.com/repos/acme/repo-0/commits/${"a".repeat(40)}/check-runs?per_page=100`
    ) {
      return Response.json({
        check_runs: [
          { status: "completed", conclusion: "success" },
          { status: "completed", conclusion: "failure" },
        ],
      });
    }
    if (
      url ===
      `https://api.github.com/repos/acme/repo-0/commits/${"b".repeat(40)}/check-runs?per_page=100`
    ) {
      return Response.json({
        check_runs: [{ status: "completed", conclusion: "success" }],
      });
    }
    if (url === "https://api.github.com/repos/acme/repo-0/installation") {
      assert.ok(auth?.startsWith("Bearer eyJ"));
      return Response.json({ id: 777001 });
    }
    if (url === "https://api.github.com/repos/acme/repo-0/issues/11/comments") {
      assert.equal(method, "POST");
      assert.equal(auth, "Bearer ghs_install_token_secret");
      return Response.json({
        html_url: "https://github.com/acme/repo-0/pull/11#issuecomment-1",
      });
    }
    if (url === "https://api.github.com/user/installations?per_page=100&page=1") {
      assert.equal(auth, "Bearer ghu_user_oauth_token");
      return Response.json(
        { installations: [{ id: 100 }] },
        {
          headers: {
            Link: '<https://api.github.com/user/installations?per_page=100&page=2>; rel="next"',
          },
        },
      );
    }
    if (url === "https://api.github.com/user/installations?per_page=100&page=2") {
      assert.equal(auth, "Bearer ghu_user_oauth_token");
      return Response.json({ installations: [{ id: 777001 }] });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      assert.equal(method, "POST");
      return Response.json({ access_token: "ghu_user_oauth_token" });
    }
    return new Response("Not found", { status: 404 });
  };

  const client = createGitHubAppClient(
    {
      appId: "98765",
      privateKey,
      appSlug: "owneverything-dev",
      clientId: "Iv1.test",
      clientSecret: "oauth_client_secret_value",
    },
    { fetch: mockFetch, now: () => Date.UTC(2026, 11, 19, 12, 0, 0) },
  );

  const repos = await client.listInstallationRepositories!({
    organizationId: "org-1",
    installationId: "777001",
  });
  assert.equal(repos.length, 105);
  assert.equal(repos[0]?.fullName, "acme/repo-0");
  assert.equal(repos[104]?.fullName, "acme/repo-104");

  const prs = await client.listPullRequestsByBranch!({
    organizationId: "org-1",
    installationId: "777001",
    repository: { owner: "acme", name: "repo-0" },
    headRef: "feat/sync",
  });
  assert.equal(prs.length, 2);
  assert.equal(prs[0]?.state, "open");
  assert.equal(prs[0]?.checksConclusion, "failure");
  assert.equal(prs[1]?.state, "merged");
  assert.equal(prs[1]?.checksConclusion, "success");

  const commentRes = await client.comment({
    organizationId: "org-1",
    repository: { owner: "acme", name: "repo-0" },
    number: 11,
    body: "Ready for review",
    idempotencyKey: "k1",
  });
  assert.equal(
    commentRes.url,
    "https://github.com/acme/repo-0/pull/11#issuecomment-1",
  );
  // Installation access token was cached across all three calls
  assert.equal(tokenExchangeCount, 1);

  const exchanged = await client.exchangeUserOAuthCode({
    code: "oauth-code-123",
    redirectUri: "https://app.example.test/api/github/app/callback",
  });
  assert.equal(exchanged.accessToken, "ghu_user_oauth_token");

  assert.equal(
    await client.verifyUserInstallationAccess({
      userAccessToken: exchanged.accessToken,
      githubInstallationId: "777001",
    }),
    true,
  );
  assert.equal(
    await client.verifyUserInstallationAccess({
      userAccessToken: exchanged.accessToken,
      githubInstallationId: "888888",
    }),
    false,
  );
});

test("githubAppPlugin provides ScmClientPort only when configured", () => {
  const pluginsUnconf = new PluginRegistry();
  const unconf = githubAppPlugin();
  pluginsUnconf.register(unconf.manifest);
  const portsUnconf = new PortRegistry(pluginsUnconf);
  unconf.install({
    actions: new ActionRegistry(pluginsUnconf),
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(pluginsUnconf),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: portsUnconf,
  });
  assert.equal(portsUnconf.get(ScmClientPort), undefined);

  const pluginsConf = new PluginRegistry();
  const conf = githubAppPlugin({
    appId: "98765",
    privateKey,
    appSlug: "owneverything-dev",
  });
  assert.equal(conf.manifest.apiVersion, `^${PLUGIN_API_VERSION}`);
  pluginsConf.register(conf.manifest);
  const portsConf = new PortRegistry(pluginsConf);
  conf.install({
    actions: new ActionRegistry(pluginsConf),
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(pluginsConf),
    bus: new InMemoryEventBus(),
    execute: () => Promise.reject(new Error("unused")),
    ports: portsConf,
  });
  assert.ok(portsConf.get(ScmClientPort));
  assert.ok(portsConf.get(GitHubClientPort));
});
