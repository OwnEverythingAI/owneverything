import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { createGitHubAppClient } from "@owneverything/mod-github/server";
import {
  createGitHubAppCallbackHandler,
  deriveGitHubEntitlementSecret,
} from "@owneverything/mod-github/webhook";
import { resolveGitHubAppConfig } from "../server/platform.ts";

export const Route = createFileRoute("/api/github/app/callback")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const workspace = getWorkspace();
        if (!workspace) {
          return new Response("Workspace is not configured", {
            status: 503,
            headers: { "Cache-Control": "no-store" },
          });
        }
        let principal;
        try {
          principal = await workspace.principal(request.headers);
        } catch {
          return new Response(
            "Sign in to the workspace as an owner and connect the GitHub App again",
            {
              status: 403,
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          );
        }
        const appConfig = resolveGitHubAppConfig(process.env);
        if (!appConfig || !appConfig.clientId || !appConfig.clientSecret) {
          return new Response(
            "GitHub App OAuth verification is not configured on this server",
            {
              status: 503,
              headers: {
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            },
          );
        }
        const oauthClient = createGitHubAppClient(appConfig);
        return createGitHubAppCallbackHandler(
          workspace.platform.runtime,
          {
            organizationId: workspace.config.organizationId,
            secret: workspace.config.secret,
            entitlementSecret: deriveGitHubEntitlementSecret(
              workspace.config.secret,
            ),
            baseURL: workspace.config.baseURL,
          },
          () => Date.now(),
          {
            exchangeUserOAuthCode: oauthClient.exchangeUserOAuthCode,
            verifyUserInstallationAccess:
              oauthClient.verifyUserInstallationAccess,
            redirectUri: new URL(
              "/api/github/app/callback",
              workspace.config.baseURL,
            ).toString(),
            requireOnInstall: true,
          },
        )(request, principal);
      },
    },
  },
});
