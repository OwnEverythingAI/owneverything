import "./ui-plugin-frame.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import type {
  UiPluginCapabilities,
  UiPluginCapabilityGrant,
  UiPluginRevisionSummary,
} from "@owneverything/contracts";
import { LIVE_INVALIDATION_EVENT, type InvalidationHint } from "./live-sync.ts";
import { useRecordNavigation } from "./records/workspace-records.tsx";
import { createSyntheticUiPluginSession } from "./ui-plugin-synthetic.ts";

export interface UiPluginSandboxFrameProps {
  pluginId: string;
  slug: string;
  pluginName: string;
  revision: UiPluginRevisionSummary;
  previewMode: "live" | "synthetic";
  viewerRole: string;
  allowedModules: ReadonlySet<string>;
}

function resolveDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const explicit = document.documentElement.dataset["theme"];
  if (explicit === "dark" || explicit === "light") return explicit;
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

export function shouldForwardInvalidation(
  hint: InvalidationHint,
  capabilities: UiPluginCapabilities,
): boolean {
  for (const grant of capabilities.actions) {
    if (grant.action.startsWith("workspace.customModule.")) {
      if (
        hint.module === "workspace" &&
        (hint.entity === "custom-module" ||
          hint.entity === "custom-record" ||
          hint.entity === "customModule" ||
          hint.entity === "customRecord")
      ) {
        return true;
      }
      continue;
    }
    const prefix = grant.action.split(".")[0];
    if (prefix && hint.module === prefix) return true;
  }
  return false;
}

const MAX_CLIENT_CONCURRENT_CALLS = 6;
const REFRESH_COALESCE_MS = 250;
const NAVIGATE_MOUNT_GRACE_MS = 500;

/**
 * Sandboxed opaque-origin iframe host with single-use `MessageChannel`
 * handshake, live theme sync, generic module-only refresh forwarding, and
 * synthetic preview execution for unapproved drafts (ADR 0107).
 */
export function UiPluginSandboxFrame({
  pluginId,
  slug,
  pluginName,
  revision,
  previewMode,
  viewerRole,
  allowedModules,
}: UiPluginSandboxFrameProps) {
  const router = useRouter();
  const records = useRecordNavigation();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const hasLoadedOnceRef = useRef(false);
  const loadedAtMsRef = useRef(0);
  const inFlightRef = useRef(0);
  const [mountKey, setMountKey] = useState(0);
  const [unexpectedReload, setUnexpectedReload] = useState(false);

  const syntheticSession = useMemo(
    () =>
      previewMode === "synthetic"
        ? createSyntheticUiPluginSession(revision.capabilities)
        : null,
    [previewMode, revision.capabilities, mountKey],
  );

  const frameUrl = useMemo(() => {
    const base = `/api/ui-plugins/${encodeURIComponent(pluginId)}/revisions/${encodeURIComponent(revision.id)}/frame`;
    return previewMode === "synthetic" ? `${base}?preview=synthetic` : base;
  }, [pluginId, revision.id, previewMode]);

  const teardownPort = () => {
    if (portRef.current) {
      portRef.current.onmessage = null;
      portRef.current.close();
      portRef.current = null;
    }
  };

  useEffect(() => {
    hasLoadedOnceRef.current = false;
    setUnexpectedReload(false);
    return () => {
      teardownPort();
    };
  }, [frameUrl, mountKey]);

  // Forward coalesced, generic module-level refresh hints only for authorized entity families (never org or record IDs).
  useEffect(() => {
    if (previewMode !== "live") return;
    const pendingModules = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const port = portRef.current;
      if (!port) {
        pendingModules.clear();
        return;
      }
      for (const mod of pendingModules) {
        port.postMessage({ type: "oe:refresh", module: mod });
      }
      pendingModules.clear();
    };
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<InvalidationHint>).detail;
      if (!detail || !portRef.current) return;
      if (!shouldForwardInvalidation(detail, revision.capabilities)) return;
      pendingModules.add(detail.module);
      if (timer === null) {
        timer = setTimeout(flush, REFRESH_COALESCE_MS);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
      if (timer !== null) clearTimeout(timer);
      pendingModules.clear();
    };
  }, [previewMode, revision.capabilities]);

  // Keep sandbox theme in sync with workspace light/dark toggle.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTheme = () => {
      portRef.current?.postMessage({
        type: "oe:theme",
        theme: resolveDocumentTheme(),
      });
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", syncTheme);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", syncTheme);
    };
  }, []);

  async function dispatchPluginAction(
    port: MessagePort,
    payload: {
      id: number;
      action: string;
      input: unknown;
      idempotencyKey?: string;
    },
  ) {
    if (portRef.current !== port) return;
    const reply = (msg: Record<string, unknown>) => {
      if (portRef.current === port) port.postMessage(msg);
    };
    if (inFlightRef.current >= MAX_CLIENT_CONCURRENT_CALLS) {
      reply({
        type: "oe:action:result",
        id: payload.id,
        ok: false,
        error: { status: 429, message: "Too many concurrent plugin requests" },
      });
      return;
    }
    inFlightRef.current += 1;
    try {
      if (previewMode === "synthetic" && syntheticSession) {
        const result = await syntheticSession.execute(
          payload.action,
          payload.input,
        );
        reply({
          type: "oe:action:result",
          id: payload.id,
          ok: true,
          result,
        });
        return;
      }

      const response = await fetch(
        `/api/ui-plugins/${encodeURIComponent(pluginId)}/actions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            revisionId: revision.id,
            action: payload.action,
            input: payload.input,
            ...(payload.idempotencyKey
              ? { idempotencyKey: payload.idempotencyKey }
              : {}),
          }),
        },
      );
      const raw = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        reply({
          type: "oe:action:result",
          id: payload.id,
          ok: false,
          error: {
            status: response.status,
            message:
              typeof parsed?.["error"] === "string"
                ? parsed["error"]
                : `Action failed (HTTP ${response.status})`,
          },
        });
        return;
      }
      reply({
        type: "oe:action:result",
        id: payload.id,
        ok: true,
        result: parsed?.["result"],
      });
    } catch (err) {
      const status =
        typeof (err as { status?: unknown })?.status === "number"
          ? (err as { status: number }).status
          : 500;
      reply({
        type: "oe:action:result",
        id: payload.id,
        ok: false,
        error: {
          status,
          message: err instanceof Error ? err.message : "Action failed",
        },
      });
    } finally {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
    }
  }

  function handleNavigate(target: unknown) {
    // Ignore immediate mount-time navigation attempts so a plugin cannot bounce
    // owners away from /ui/<slug> before they can review or disable it.
    if (Date.now() - loadedAtMsRef.current < NAVIGATE_MOUNT_GRACE_MS) return;
    if (!target || typeof target !== "object" || Array.isArray(target)) return;
    const raw = target as {
      module?: unknown;
      recordType?: unknown;
      recordId?: unknown;
    };
    if (typeof raw.module !== "string" || !allowedModules.has(raw.module)) {
      return;
    }
    if (
      typeof raw.recordType === "string" &&
      typeof raw.recordId === "string" &&
      records
    ) {
      records.open({
        module: raw.module,
        type: raw.recordType,
        id: raw.recordId,
      });
      return;
    }
    void router.navigate({
      to: "/$module",
      params: { module: raw.module },
    });
  }

  function handleIframeLoad() {
    if (hasLoadedOnceRef.current) {
      // Fail closed on any unexpected subframe navigation or self-reload.
      teardownPort();
      setUnexpectedReload(true);
      return;
    }
    hasLoadedOnceRef.current = true;
    loadedAtMsRef.current = Date.now();
    const win = iframeRef.current?.contentWindow;
    if (!win) return;

    teardownPort();
    const channel = new MessageChannel();
    portRef.current = channel.port1;
    channel.port1.onmessage = (event: MessageEvent<unknown>) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      const record = msg as Record<string, unknown>;
      if (
        record["type"] === "oe:action" &&
        typeof record["id"] === "number" &&
        typeof record["action"] === "string"
      ) {
        void dispatchPluginAction(channel.port1, {
          id: record["id"],
          action: record["action"],
          input: record["input"],
          ...(typeof record["idempotencyKey"] === "string"
            ? { idempotencyKey: record["idempotencyKey"] }
            : {}),
        });
      } else if (record["type"] === "oe:navigate") {
        handleNavigate(record["target"]);
      }
    };
    channel.port1.start();

    const theme = resolveDocumentTheme();
    win.postMessage(
      {
        type: "oe:init",
        theme,
        context: {
          pluginId,
          slug,
          revisionId: revision.id,
          sdkVersion: revision.sdkVersion,
          previewMode,
          viewerRole,
          theme,
          capabilities: revision.capabilities,
        },
      },
      "*",
      [channel.port2],
    );
  }

  if (unexpectedReload) {
    return (
      <div className="ui-plugin-state-card" role="alert">
        <h2>Plugin stopped after unexpected reload</h2>
        <p>
          For safety, OwnEverything revokes the plugin bridge whenever a
          sandboxed view attempts to navigate or reload itself.
        </p>
        <div>
          <button
            type="button"
            className="primary"
            onClick={() => setMountKey((k) => k + 1)}
          >
            Remount plugin
          </button>
        </div>
      </div>
    );
  }

  return (
    <iframe
      key={`${frameUrl}:${mountKey}`}
      ref={iframeRef}
      className="ui-plugin-iframe"
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      src={frameUrl}
      title={pluginName}
      onLoad={handleIframeLoad}
    />
  );
}

export interface CapabilityDiffItem {
  readonly grant: UiPluginCapabilityGrant;
  readonly change: "added" | "changed" | "unchanged" | "removed";
  readonly isWrite: boolean;
}

export function diffUiPluginCapabilities(
  next: UiPluginCapabilities,
  baseline: UiPluginCapabilities | null,
): CapabilityDiffItem[] {
  const prevByAction = new Map(
    (baseline?.actions ?? []).map((grant) => [grant.action, grant]),
  );
  const nextActions = new Set(next.actions.map((g) => g.action));
  const isWriteAction = (action: string) =>
    action.endsWith(".create") ||
    action.endsWith(".update") ||
    action.endsWith(".delete");
  const items: CapabilityDiffItem[] = next.actions.map((grant) => {
    const prev = prevByAction.get(grant.action);
    const isWrite = isWriteAction(grant.action);
    if (!prev) {
      return { grant, change: "added", isWrite };
    }
    const prevScope = JSON.stringify({
      moduleSlugs: [...(prev.moduleSlugs ?? [])].sort(),
      projectIds: [...(prev.projectIds ?? [])].sort(),
    });
    const nextScope = JSON.stringify({
      moduleSlugs: [...(grant.moduleSlugs ?? [])].sort(),
      projectIds: [...(grant.projectIds ?? [])].sort(),
    });
    return {
      grant,
      change: prevScope === nextScope ? "unchanged" : "changed",
      isWrite,
    };
  });
  for (const prev of baseline?.actions ?? []) {
    if (!nextActions.has(prev.action)) {
      items.push({
        grant: prev,
        change: "removed",
        isWrite: isWriteAction(prev.action),
      });
    }
  }
  return items;
}
