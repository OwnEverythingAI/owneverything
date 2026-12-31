import { useCallback, useEffect, useState, type ReactNode } from "react";
import { z } from "zod";
import { PersonalToken } from "@owneverything/contracts";
import {
  AskAiProvider,
  type AskAiStartThreadInput,
} from "@owneverything/ui";
import { useActionClient } from "../use-action-client.ts";

/** Where a member connects their own AI client: the Agents app's connect view. */
const CONNECT_HREF = "/agents?tab=mcp";

const DESKTOP_START_THREAD_MAX_PROMPT_CHARS = 4000;
const DESKTOP_START_THREAD_MAX_TITLE_CHARS = 160;

/**
 * Builds the `oe-desktop://start-thread` handoff URL intercepted by OwnEverything
 * Desktop's inline workspace WebView host (never navigates away from the page).
 */
export function buildDesktopStartThreadUrl(
  prompt: string,
  title?: string,
): string {
  const params = new URLSearchParams();
  const normalizedPrompt = prompt
    .trim()
    .slice(0, DESKTOP_START_THREAD_MAX_PROMPT_CHARS);
  if (normalizedPrompt) {
    params.set("prompt", normalizedPrompt);
  }
  const normalizedTitle = title
    ?.trim()
    .slice(0, DESKTOP_START_THREAD_MAX_TITLE_CHARS);
  if (normalizedTitle) {
    params.set("title", normalizedTitle);
  }
  const query = params.toString();
  return query
    ? `oe-desktop://start-thread?${query}`
    : "oe-desktop://start-thread";
}

function readDesktopThreadBridgeFlag(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset.oeDesktopThreadBridge === "1";
}

/**
 * Tells every "Ask your AI" block (ADR 0074) whether the workspace is embedded
 * inside OwnEverything Desktop with the Thread bridge active (switching blocks
 * to "Start a thread") or running standalone in a browser (showing whether this
 * member has an active Personal AI Connection and linking to connect one).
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
  const [hasDesktopThreadBridge, setHasDesktopThreadBridge] = useState<boolean>(
    readDesktopThreadBridgeFlag,
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setHasDesktopThreadBridge(readDesktopThreadBridgeFlag());
    sync();
    const el = document.documentElement;
    let observer: MutationObserver | undefined;
    if (el && typeof MutationObserver === "function") {
      observer = new MutationObserver(sync);
      observer.observe(el, {
        attributes: true,
        attributeFilter: ["data-oe-desktop-thread-bridge"],
      });
    }
    window.addEventListener("oe-desktop-embed-change", sync);
    return () => {
      observer?.disconnect();
      window.removeEventListener("oe-desktop-embed-change", sync);
    };
  }, []);

  const allowed =
    !hasDesktopThreadBridge &&
    canConnect &&
    !!actions?.permissions.includes("personal-token:self");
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

  const startThread = useCallback(({ prompt, title }: AskAiStartThreadInput) => {
    if (typeof window === "undefined") return;
    window.location.assign(buildDesktopStartThreadUrl(prompt, title));
  }, []);

  return (
    <AskAiProvider
      connection={
        hasDesktopThreadBridge || connected === undefined
          ? undefined
          : { connected, href: CONNECT_HREF }
      }
      startThread={hasDesktopThreadBridge ? startThread : undefined}
    >
      {children}
    </AskAiProvider>
  );
}
