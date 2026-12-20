import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import {
  sanitizeGitHubReturnPath,
  signGitHubAppState,
} from "@owneverything/mod-github/webhook";
import { resolveGitHubAppConfig } from "../server/platform.ts";

export const Route = createFileRoute("/api/github/app/start")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const headers = {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        };
        const workspace = getWorkspace();
        if (!workspace) {
          return new Response("Workspace is not configured", {
            status: 503,
            headers,
          });
        }
        const appConfig = resolveGitHubAppConfig(process.env);
        if (!appConfig || !appConfig.clientId || !appConfig.clientSecret) {
          return new Response("GitHub App is not configured on this server", {
            status: 503,
            headers,
          });
        }
        let principal;
        try {
          principal = await workspace.principal(request.headers);
        } catch {
          return new Response(
            "Sign in to the workspace as an owner to connect the GitHub App",
            { status: 403, headers },
          );
        }
        if (
          principal.actor.kind !== "user" ||
          !principal.permissions.includes("github:configure")
        ) {
          return new Response(
            "Only a workspace owner may connect the GitHub App",
            { status: 403, headers },
          );
        }
        const url = new URL(request.url);
        const returnTo = sanitizeGitHubReturnPath(
          url.searchParams.get("returnTo"),
        );
        const state = signGitHubAppState({
          secret: workspace.config.secret,
          organizationId: workspace.config.organizationId,
          userId: principal.actor.id,
          returnTo,
        });
        const webBase = (appConfig.webBaseUrl ?? "https://github.com").replace(
          /\/+$/,
          "",
        );
        const installUrl = new URL(
          `${webBase}/apps/${encodeURIComponent(appConfig.appSlug)}/installations/new`,
        );
        installUrl.searchParams.set("state", state);
        return new Response(null, {
          status: 303,
          headers: {
            ...headers,
            Location: installUrl.toString(),
          },
        });
      },
    },
  },
});
