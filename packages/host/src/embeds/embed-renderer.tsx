import {
  Component,
  Suspense,
  useMemo,
  type ReactNode,
} from "react";
import type {
  ActionClient,
  EmbedRenderer,
  RecordNavigation,
  WebEmbedDescriptor,
  WebModule,
} from "@owneverything/core/web";
import { filterEnabledModules, useHostContext } from "../context.ts";
import { useActionClient } from "../use-action-client.ts";

const SLUG_RE = /^[a-z][a-z0-9-]{0,79}$/;
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeConfigValue(value: unknown, depth: number): unknown {
  if (depth > 6) return undefined;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => sanitizeConfigValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    ).slice(0, 50)) {
      if (BLOCKED_KEYS.has(key)) continue;
      const sanitized = sanitizeConfigValue(entry, depth + 1);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  }
  return undefined;
}

function sanitizeConfigObject(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const sanitized = sanitizeConfigValue(raw, 0);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return {};
  }
  return sanitized as Record<string, unknown>;
}

function safeStableConfigKey(value: Readonly<Record<string, unknown>>): string {
  const sortValue = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sortValue);
    if (input && typeof input === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        if (BLOCKED_KEYS.has(key)) continue;
        sorted[key] = sortValue((input as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return input;
  };
  try {
    return JSON.stringify(sortValue(value)) ?? "{}";
  } catch {
    return "{}";
  }
}

class EmbedErrorBoundary extends Component<
  { children: ReactNode; title: string },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="oe-embed-fallback" role="alert">
          <p>Unable to display embedded {this.props.title}.</p>
        </div>
      );
    }
    return this.props.children;
  }
}

function EmbedFallback({
  message,
  role = "status",
}: {
  message: string;
  role?: "status" | "alert";
}) {
  return (
    <div className="oe-embed-fallback" role={role}>
      <p>{message}</p>
    </div>
  );
}

export interface BuildEmbedRendererOptions {
  readonly modules: readonly WebModule[];
  readonly enabledApps?: readonly string[] | undefined;
  readonly actions?: ActionClient | undefined;
  readonly records?: RecordNavigation | undefined;
}

export function buildEmbedRenderer({
  modules,
  enabledApps,
  actions,
  records,
}: BuildEmbedRendererOptions): EmbedRenderer {
  const enabledModules = enabledApps
    ? filterEnabledModules(modules, enabledApps)
    : [...modules];

  const findContribution = (moduleName: string, viewKey: string) => {
    const mod = enabledModules.find(
      (entry) => entry.manifest.name === moduleName,
    );
    if (!mod) return { mod: undefined, embed: undefined };
    const embed = (mod.embedViews ?? []).find(
      (entry) => entry.viewKey === viewKey,
    );
    return { mod, embed };
  };

  return {
    listAvailable(): readonly WebEmbedDescriptor[] {
      if (!actions) return [];
      const descriptors: WebEmbedDescriptor[] = [];
      for (const mod of enabledModules) {
        for (const embed of mod.embedViews ?? []) {
          if (!actions.permissions.includes(embed.permission)) continue;
          descriptors.push({
            module: mod.manifest.name,
            viewKey: embed.viewKey,
            title: embed.title,
            ...(embed.description !== undefined
              ? { description: embed.description }
              : {}),
            hasPicker: Boolean(embed.pickerComponent),
          });
        }
      }
      return descriptors;
    },

    render({ module, viewKey, config, compact }) {
      if (!SLUG_RE.test(module) || !SLUG_RE.test(viewKey)) {
        return <EmbedFallback message="Invalid embedded view reference." role="alert" />;
      }
      if (!actions) {
        return <EmbedFallback message="Sign in to view this embedded content." />;
      }
      const { mod, embed } = findContribution(module, viewKey);
      if (!mod) {
        const title = modules.find(
          (entry) => entry.manifest.name === module,
        )?.title;
        return (
          <EmbedFallback
            message={
              title
                ? `The ${title} app is not enabled in this workspace.`
                : "The app for this embedded view is not enabled in this workspace."
            }
          />
        );
      }
      if (!embed) {
        return (
          <EmbedFallback message="This embedded view is no longer available." />
        );
      }
      if (!actions.permissions.includes(embed.permission)) {
        return (
          <EmbedFallback
            message={`You do not have permission to view this embedded ${embed.title}.`}
          />
        );
      }

      const sanitized = sanitizeConfigObject(config);
      let validated: Readonly<Record<string, unknown>> = sanitized;
      if (embed.validateConfig) {
        try {
          validated = embed.validateConfig(sanitized);
        } catch {
          return <EmbedFallback message="Invalid embed configuration." role="alert" />;
        }
      }

      const configKey = safeStableConfigKey(validated);
      const EmbedComponent = embed.component;
      return (
        <EmbedErrorBoundary
          key={`${module}:${viewKey}:${configKey}`}
          title={embed.title}
        >
          <Suspense
            fallback={
              <p className="module-status" role="status">
                Loading {embed.title}…
              </p>
            }
          >
            <EmbedComponent
              module={module}
              viewKey={viewKey}
              config={validated}
              actions={actions}
              {...(records ? { records } : {})}
              {...(compact !== undefined ? { compact } : {})}
            />
          </Suspense>
        </EmbedErrorBoundary>
      );
    },

    renderPicker({ module, viewKey, initialConfig, onConfirm, onCancel }) {
      if (!SLUG_RE.test(module) || !SLUG_RE.test(viewKey) || !actions) {
        return null;
      }
      const { mod, embed } = findContribution(module, viewKey);
      if (!mod || !embed || !embed.pickerComponent) {
        return null;
      }
      if (!actions.permissions.includes(embed.permission)) {
        return null;
      }

      let safeInitial: Readonly<Record<string, unknown>> | undefined;
      if (initialConfig) {
        const sanitized = sanitizeConfigObject(initialConfig);
        if (embed.validateConfig) {
          try {
            safeInitial = embed.validateConfig(sanitized);
          } catch {
            safeInitial = sanitized;
          }
        } else {
          safeInitial = sanitized;
        }
      }

      const pickerConfigKey = safeStableConfigKey(safeInitial ?? {});
      const PickerComponent = embed.pickerComponent;
      return (
        <EmbedErrorBoundary
          key={`${module}:${viewKey}:picker:${pickerConfigKey}`}
          title={embed.title}
        >
          <Suspense
            fallback={
              <p className="module-status" role="status">
                Loading {embed.title} options…
              </p>
            }
          >
            <PickerComponent
              actions={actions}
              {...(safeInitial !== undefined ? { initialConfig: safeInitial } : {})}
              onConfirm={onConfirm}
              onCancel={onCancel}
            />
          </Suspense>
        </EmbedErrorBoundary>
      );
    },
  };
}

export function useEmbedRenderer(records?: RecordNavigation): EmbedRenderer {
  const { host, workspace } = useHostContext();
  const actions = useActionClient();
  return useMemo(
    () =>
      buildEmbedRenderer({
        modules: host.modules,
        enabledApps: workspace.enabledApps,
        actions,
        records,
      }),
    [host.modules, workspace.enabledApps, actions, records],
  );
}
