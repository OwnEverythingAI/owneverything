import { z } from "zod";
import {
  ActionError,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
} from "@owneverything/core";
import {
  RemotePluginManifest,
  type RemotePluginRuntimeReference,
} from "@owneverything/contracts";

/** The only action a run may always call: reporting its own result. */
export const COMPLETE_ACTION = "remote-plugins.run.complete";
export const REPORT_PERMISSION = "remote-plugins:report";
/** Time after the plugin's timeout during which the worker may still record the outcome. */
export const LEASE_GRACE_SECONDS = 30;
export const MAX_ATTEMPTS = 3;

/** Workspace roles mapped to permissions, as the composition root defines them. */
export type RemotePluginRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

/**
 * Converts a command's JSON Schema into a validator. Only the subset Zod can
 * represent is accepted; anything else is refused at registration.
 */
export function commandSchema(schema: Record<string, unknown>): z.ZodType {
  return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
}

export function parseManifest(value: unknown): RemotePluginManifest {
  const parsed = RemotePluginManifest.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ActionError(
      "INVALID_INPUT",
      `Manifest ${issue.path.join(".") || "root"}: ${issue.message}`,
    );
  }
  for (const command of parsed.data.commands)
    for (const [kind, schema] of [
      ["input", command.input],
      ["result", command.result],
    ] as const)
      try {
        commandSchema(schema);
      } catch {
        throw new ActionError(
          "INVALID_INPUT",
          `Command ${command.name} has an unsupported ${kind} schema`,
        );
      }
  return parsed.data;
}

/** How the composition currently defines each declared action. */
export function capabilities(
  registry: ActionRegistry,
  manifest: RemotePluginManifest,
) {
  const described = new Map(registry.describe().map((a) => [a.name, a]));
  return manifest.capabilities.actions.map((action) => {
    const found = described.get(action);
    return {
      action,
      available:
        !!found &&
        (!found.mutation || found.agentInvocable) &&
        !action.startsWith("remote-plugins."),
      permission: found?.permission ?? null,
      mutation: found?.mutation ?? null,
    };
  });
}

/**
 * Registration and enablement checks: every declared action exists, is callable
 * by agents and is guarded by a permission the owner holds; every declared
 * event is published by an installed plugin.
 */
export function assertGrantable(
  registry: ActionRegistry,
  manifest: RemotePluginManifest,
  ctx: ActionContext,
) {
  for (const action of manifest.capabilities.actions) {
    if (action.startsWith("remote-plugins."))
      throw new ActionError(
        "INVALID_INPUT",
        "Remote plugins cannot call remote-plugins actions",
      );
    let found;
    try {
      found = registry.get(action);
    } catch {
      throw new ActionError("INVALID_INPUT", `Unknown action: ${action}`);
    }
    if (found.mutation && !found.agentInvocable)
      throw new ActionError(
        "INVALID_INPUT",
        `${action} is a mutation that is not agent-invocable`,
      );
    if (!ctx.permissions.includes(found.permission))
      throw new ActionError(
        "FORBIDDEN",
        `You do not hold ${found.permission}, which ${action} requires`,
      );
  }
  const published = new Set(
    registry.plugins.list().flatMap((m) => m.publishes),
  );
  for (const event of manifest.capabilities.events)
    if (!published.has(event))
      throw new ActionError("INVALID_INPUT", `Unknown event type: ${event}`);
}

/**
 * The run credential's scope: declared actions that still exist, are callable
 * by agents and are guarded by a permission the responsible owner currently
 * holds, plus result reporting. Permissions are exactly those actions'.
 */
export function runScope(
  registry: ActionRegistry,
  manifest: RemotePluginManifest,
  ownerPermissions: readonly string[],
) {
  const allowed = capabilities(registry, manifest).filter(
    (c) => c.available && ownerPermissions.includes(c.permission!),
  );
  return {
    actions: [...allowed.map((c) => c.action), COMPLETE_ACTION].sort(),
    permissions: [
      ...new Set([...allowed.map((c) => c.permission!), REPORT_PERMISSION]),
    ].sort(),
  };
}

export async function requireOwner(ctx: ActionContext) {
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  )
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage remote plugins",
    );
}

export const runtimeLabel = (runtime: RemotePluginRuntimeReference) =>
  runtime.kind === "image" ? runtime.image : `sha256:${runtime.sha256}`;

export const byteLength = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value ?? null));
