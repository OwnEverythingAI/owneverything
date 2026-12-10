import { useEffect, useState, type ReactNode } from "react";
import { z } from "zod";
import { PersonalToken } from "@owneverything/contracts";
import { AskAiProvider } from "@owneverything/ui";
import { useActionClient } from "../use-action-client.ts";

/** Where a member connects their own AI client: the Agents app's connect view. */
const CONNECT_HREF = "/agents?tab=mcp";

/**
 * Tells every "Ask your AI" block (ADR 0074) whether this member has an
 * active Personal AI Connection (ADR 0062). It says nothing while that is
 * loading, when the list cannot be read, when it is not the member's to list,
 * or when the Agents app, which holds the connect view, is not enabled.
 */
export function AiConnection({
  canConnect,
  children,
}: {
  /** The Agents app is enabled, so the link to connect a client leads somewhere. */
  canConnect: boolean;
  children: ReactNode;
}) {
  const actions = useActionClient();
  const allowed =
    canConnect && !!actions?.permissions.includes("personal-token:self");
  const [connected, setConnected] = useState<boolean>();
  useEffect(() => {
    if (!actions || !allowed) return setConnected(undefined);
    let cancelled = false;
    const load = () =>
      void actions
        .execute("workspace.personalToken.list", {})
        .then((raw) => {
          if (cancelled) return;
          setConnected(
            z
              .array(PersonalToken)
              .parse(raw)
              .some((token) => token.status === "active"),
          );
        })
        .catch(() => undefined);
    load();
    // The connect view opens in another tab; coming back shows the result.
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", load);
    };
  }, [actions, allowed]);
  return (
    <AskAiProvider
      connection={
        connected === undefined ? undefined : { connected, href: CONNECT_HREF }
      }
    >
      {children}
    </AskAiProvider>
  );
}
