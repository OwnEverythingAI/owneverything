import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";
import { buildEmbedRenderer } from "./embed-renderer.tsx";

function makeActions(permissions: readonly string[]): ActionClient {
  return {
    permissions,
    async execute() {
      return null;
    },
  };
}

function makeTestModules(capturedConfigs: unknown[]): readonly WebModule[] {
  const projects: WebModule = {
    manifest: {
      name: "projects",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Projects",
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: ["project:read"],
    },
    title: "Projects",
    description: "Projects module",
    component: () => null,
    embedViews: [
      {
        viewKey: "issues",
        title: "Projects issues",
        description: "Live filtered issues",
        permission: "project:read",
        validateConfig(raw) {
          if (raw["invalid"] === true) {
            throw new Error("Invalid config");
          }
          const rawLimit = typeof raw["limit"] === "number" ? raw["limit"] : 20;
          if (rawLimit < 1 || rawLimit > 50) {
            throw new Error("Limit out of range");
          }
          return {
            ...raw,
            limit: rawLimit,
          };
        },
        component: ({ config, compact }) => {
          capturedConfigs.push({ config, compact });
          return createElement(
            "div",
            {
              "data-testid": "projects-embed",
              "data-limit": String(config["limit"]),
            },
            "Issues embed",
          );
        },
        pickerComponent: ({ initialConfig }) =>
          createElement(
            "div",
            { "data-testid": "projects-picker" },
            `Picker limit=${String(initialConfig?.["limit"] ?? "none")}`,
          ),
      },
    ],
  };

  const crm: WebModule = {
    manifest: {
      name: "crm",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "CRM",
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: ["customer:read"],
    },
    title: "CRM",
    description: "CRM module",
    component: () => null,
    embedViews: [
      {
        viewKey: "records",
        title: "CRM records",
        permission: "customer:read",
        component: () =>
          createElement("div", { "data-testid": "crm-embed" }, "CRM records"),
      },
    ],
  };

  return [projects, crm];
}

test("buildEmbedRenderer listAvailable filters by enabledApps and actions.permissions", () => {
  const modules = makeTestModules([]);

  const anon = buildEmbedRenderer({
    modules,
    enabledApps: ["projects", "crm"],
    actions: undefined,
  });
  assert.deepEqual(anon.listAvailable(), []);

  const projectsOnly = buildEmbedRenderer({
    modules,
    enabledApps: ["projects"],
    actions: makeActions(["project:read", "customer:read"]),
  });
  assert.deepEqual(
    projectsOnly.listAvailable().map((d) => `${d.module}/${d.viewKey}:${d.hasPicker}`),
    ["projects/issues:true"],
  );

  const limitedPerm = buildEmbedRenderer({
    modules,
    enabledApps: ["projects", "crm"],
    actions: makeActions(["customer:read"]),
  });
  assert.deepEqual(
    limitedPerm.listAvailable().map((d) => `${d.module}/${d.viewKey}:${d.hasPicker}`),
    ["crm/records:false"],
  );
});

test("buildEmbedRenderer enforces ACL, enabledApps, and invalid viewKey/slug fallbacks without throwing", () => {
  const modules = makeTestModules([]);

  const unauthHtml = renderToStaticMarkup(
    buildEmbedRenderer({ modules, enabledApps: ["projects"] }).render({
      module: "projects",
      viewKey: "issues",
      config: {},
    }),
  );
  assert.match(unauthHtml, /Sign in to view this embedded content/);

  const renderer = buildEmbedRenderer({
    modules,
    enabledApps: ["projects"],
    actions: makeActions(["customer:read"]),
  });

  const disabledHtml = renderToStaticMarkup(
    renderer.render({ module: "crm", viewKey: "records", config: {} }),
  );
  assert.match(disabledHtml, /Embedded view unavailable/);
  assert.match(disabledHtml, /crm/);

  const missingViewHtml = renderToStaticMarkup(
    renderer.render({ module: "projects", viewKey: "nonexistent", config: {} }),
  );
  assert.match(missingViewHtml, /projects\/nonexistent/);
  assert.match(missingViewHtml, /not registered/);

  const forbiddenHtml = renderToStaticMarkup(
    renderer.render({ module: "projects", viewKey: "issues", config: {} }),
  );
  assert.match(
    forbiddenHtml,
    /You do not have permission to view this embedded Projects issues/,
  );

  const badSlugHtml = renderToStaticMarkup(
    renderer.render({ module: "../evil", viewKey: "issues", config: {} }),
  );
  assert.match(badSlugHtml, /Invalid embedded view reference/);

  const badViewSlugHtml = renderToStaticMarkup(
    renderer.render({ module: "projects", viewKey: "BAD_VIEW", config: {} }),
  );
  assert.match(badViewSlugHtml, /Invalid embedded view reference/);
});

test("buildEmbedRenderer strips prototype-pollution keys, bounds nesting, and catches validateConfig errors", () => {
  const captured: unknown[] = [];
  const modules = makeTestModules(captured);
  const renderer = buildEmbedRenderer({
    modules,
    enabledApps: ["projects"],
    actions: makeActions(["project:read"]),
  });

  const malicious = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"limit":15,"badNum":null,"deep":{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"tooDeep":1}}}}}}}}}',
  ) as Record<string, unknown>;
  malicious["nanValue"] = Number.NaN;
  malicious["oversizedList"] = Array.from({ length: 80 }, (_, idx) => idx);

  const okHtml = renderToStaticMarkup(
    renderer.render({
      module: "projects",
      viewKey: "issues",
      config: malicious,
      compact: true,
    }),
  );
  assert.match(okHtml, /Issues embed/);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(captured.length, 1);

  const received = captured[0] as {
    config: Record<string, unknown>;
    compact: boolean;
  };
  assert.equal(received.compact, true);
  assert.equal(received.config["limit"], 15);
  assert.equal(Object.hasOwn(received.config, "__proto__"), false);
  assert.equal(Object.hasOwn(received.config, "constructor"), false);
  assert.equal(Object.hasOwn(received.config, "prototype"), false);
  assert.equal(Object.hasOwn(received.config, "nanValue"), false);
  assert.equal((received.config["oversizedList"] as unknown[]).length, 50);

  // Depth > 6 is dropped
  const deepF = (((received.config["deep"] as any)?.a?.b?.c?.d?.e?.f) ??
    {}) as Record<string, unknown>;
  assert.equal(Object.hasOwn(deepF, "g"), false);

  // validateConfig throwing degrades gracefully to alert fallback
  const invalidHtml = renderToStaticMarkup(
    renderer.render({
      module: "projects",
      viewKey: "issues",
      config: { invalid: true },
    }),
  );
  assert.match(invalidHtml, /Invalid embed configuration/);

  const hugeLimitHtml = renderToStaticMarkup(
    renderer.render({
      module: "projects",
      viewKey: "issues",
      config: { limit: 9999 },
    }),
  );
  assert.match(hugeLimitHtml, /Invalid embed configuration/);
});

test("buildEmbedRenderer renderPicker enforces ACL/enabledApps and sanitizes initialConfig", () => {
  const modules = makeTestModules([]);
  const renderer = buildEmbedRenderer({
    modules,
    enabledApps: ["projects"],
    actions: makeActions(["project:read"]),
  });

  // Disabled module picker -> null
  assert.equal(
    renderer.renderPicker?.({
      module: "crm",
      viewKey: "records",
      onConfirm() {},
      onCancel() {},
    }),
    null,
  );

  // Missing permission -> null
  const noPermRenderer = buildEmbedRenderer({
    modules,
    enabledApps: ["projects"],
    actions: makeActions([]),
  });
  assert.equal(
    noPermRenderer.renderPicker?.({
      module: "projects",
      viewKey: "issues",
      onConfirm() {},
      onCancel() {},
    }),
    null,
  );

  // Permitted -> renders picker with validated/sanitized initialConfig
  const pickerHtml = renderToStaticMarkup(
    renderer.renderPicker?.({
      module: "projects",
      viewKey: "issues",
      initialConfig: JSON.parse('{"__proto__":{"x":1},"limit":12}'),
      onConfirm() {},
      onCancel() {},
    }),
  );
  assert.match(pickerHtml, /Picker limit=12/);
});
