import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { ActionRuntime, Db, Principal } from "@owneverything/core";
import { oauthStates } from "./schema.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import {
  googleProfile,
  googleToken,
  type GoogleConfig,
} from "./google-http.ts";
export function createInboxOAuthCallback(
  platform: { runtime: ActionRuntime; db: Db },
  config: GoogleConfig & { encryptionKey: string; callbackUrl: string },
) {
  return async (request: Request, principal: Principal) => {
    const headers = {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    };
    try {
      const url = new URL(request.url),
        id = z.uuid().parse(url.searchParams.get("state")),
        code = z.string().min(1).max(8000).parse(url.searchParams.get("code"));
      if (url.searchParams.has("error"))
        throw new Error("Google consent declined");
      await platform.runtime.execute(
        "inbox.oauth.consume",
        { id },
        principal,
        randomUUID(),
      );
      const [s] = await platform.db
        .select()
        .from(oauthStates)
        .where(
          and(
            eq(oauthStates.organizationId, principal.organizationId),
            eq(oauthStates.id, id),
          ),
        );
      if (!s || s.ownerId !== principal.actor.id)
        throw new Error("OAuth state unavailable");
      const verifier = openCredential(
        s.verifier,
        credentialKey(config.encryptionKey),
        principal.organizationId,
        id,
        1,
      );
      const token = await googleToken(config, {
        grant_type: "authorization_code",
        code,
        redirect_uri: config.callbackUrl,
        code_verifier: verifier,
      });
      const granted = new Set((token.scope ?? "").split(" "));
      if (
        !token.refresh_token ||
        ![
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.send",
        ].every((scope) => granted.has(scope))
      )
        throw new Error("Required Google grants unavailable");
      const profile = await googleProfile(config, token.access_token);
      await platform.runtime.execute(
        "inbox.oauth.complete",
        { id, email: profile.emailAddress, refreshToken: token.refresh_token },
        {
          organizationId: principal.organizationId,
          actor: { kind: "service", id: "inbox.oauth" },
          permissions: ["inbox:run"],
        },
        randomUUID(),
      );
      return new Response(null, {
        status: 303,
        headers: {
          ...headers,
          Location: new URL("/inbox", config.callbackUrl).toString(),
        },
      });
    } catch {
      return new Response(
        "Google connection could not be completed. Return to Inbox and connect again.",
        { status: 400, headers },
      );
    }
  };
}
