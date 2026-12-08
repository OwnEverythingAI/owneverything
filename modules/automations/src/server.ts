import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  configurationHistory,
  configurationRevision,
  currentConfiguration,
  publishConfiguration,
  requireWorkspaceMember,
  workspaceMemberNames,
  workspaceRole,
  type ActionContext,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  AutomationCatalog,
  ConfigurationRevision,
  AutomationPreview,
  AutomationRun,
  AutomationsConfiguration,
  AutomationsDraft,
  AutomationsState,
  ExternalToolPort,
  PublishAutomations,
  RevertAutomations,
  automationsConfigurationKey as key,
  type EventDefinition,
  type EventEnvelope,
} from "@owneverything/contracts";
import { manifest, events, serviceId } from "./index.ts";
import { runs } from "./schema.ts";
import { migrateAutomations } from "./migrate.ts";
import {
  automationDraftFromStarterRecipe,
  buildAutomationExecutionCall,
  buildCatalog,
  canonical,
  checkAutomation,
  mapInput,
  matches,
  parseExternalToolAction,
} from "./rules.ts";

export {
  automationDraftFromStarterRecipe,
  buildAutomationExecutionCall,
  buildCatalog,
  events,
  manifest,
  parseExternalToolAction,
};
export type AutomationRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;
export interface AutomationsOptions {
  /** The host role map. Automations run with the responsible member's current role grants. */
  rolePermissions?: AutomationRolePermissions;
  /** Typed events (each module's `events` export) that automations may react to. */
  events?: readonly EventDefinition[];
}

const SCHEMA_VERSION = 1;
const empty: AutomationsConfiguration = { automations: [] };
const Planned = z.array(
  z.object({
    automationId: z.uuid(),
    revisionId: z.uuid(),
    name: z.string(),
    action: z.string(),
    input: z.record(z.string(), z.unknown()),
    responsibleMemberId: z.string(),
    permissions: z.array(z.string()),
    blocked: z.string().nullable(),
  }),
);
const DispatchInput = z.strictObject({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(200),
  payload: z.unknown(),
});
const RecordInput = z.strictObject({
  automationId: z.uuid(),
  revisionId: z.uuid(),
  eventId: z.string().min(1).max(200),
  eventType: z.string().min(1).max(200),
  action: z.string().min(1).max(200),
  responsibleMemberId: z.string().min(1),
  outcome: z.enum(["succeeded", "failed"]),
  error: z.string().max(500).nullable(),
});

/** Deterministic per automation, revision and event, so redelivery reuses the receipt. */
export function automationRetryKey(
  automationId: string,
  revisionId: string,
  eventId: string,
) {
  const readable = `automation:${automationId}:${revisionId}:${eventId}`;
  return readable.length <= 200
    ? readable
    : `automation:${createHash("sha256").update(readable).digest("hex")}`;
}

/** Errors are stored for people to read: codes and schema paths, never stack traces or values. */
function sanitize(error: unknown): string {
  if (error instanceof ActionError)
    return `${error.code}: ${error.message}`.slice(0, 500);
  if (error instanceof z.ZodError)
    return `INVALID_INPUT: ${error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "input"} ${i.message}`)
      .join("; ")}`.slice(0, 500);
  return "Unexpected error; the outbox will retry this event";
}

function human(ctx: ActionContext) {
  if (ctx.actor.kind === "user" && ctx.actor.automation)
    throw new ActionError("FORBIDDEN", "Automations cannot change automations");
  return requireWorkspaceMember(ctx);
}
function service(ctx: ActionContext) {
  if (ctx.actor.kind !== "service" || ctx.actor.id !== serviceId)
    throw new ActionError("FORBIDDEN", "Only the automations worker may dispatch");
}

export function createAutomationsPlugin(
  options: AutomationsOptions = {},
): ServerPlugin {
  const definitions = options.events ?? [];
  const grants = options.rolePermissions;
  return {
    manifest,
    migrate: migrateAutomations,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, configurations, execute, ports }) {
      // Built on first use, after every plugin in the composition is installed.
      let memo: AutomationCatalog | undefined;
      const staticCatalog = () =>
        (memo ??= buildCatalog(
          actions.describe(),
          actions.plugins.list(),
          definitions,
        ));
      async function catalogForOrg(
        db: ActionContext["tx"],
        organizationId: string,
      ): Promise<AutomationCatalog> {
        const externalTools = ports?.get(ExternalToolPort);
        if (!externalTools) return staticCatalog();
        const [dynamicEvents, dynamicExternalTools] = await Promise.all([
          externalTools.listDynamicAutomationEvents(db, organizationId),
          externalTools.listEnabledTools(db, organizationId),
        ]);
        return buildCatalog(
          actions.describe(),
          actions.plugins.list(),
          definitions,
          {
            events: dynamicEvents,
            externalTools: dynamicExternalTools,
          },
        );
      }
      configurations.register("automations", {
        key,
        schemaVersion: SCHEMA_VERSION,
        // Upgrade preflight (ADR 0017) parses the current revision with this
        // schema, so a removed built-in event, action or input blocks the
        // upgrade. Dynamic integration pack (`ext.*`) triggers and tool actions
        // are resolved per organization at runtime rather than statically.
        schema: AutomationsConfiguration.superRefine((value, ctx) => {
          const base = staticCatalog();
          for (const automation of value.automations) {
            const dynamicEvent = automation.event.startsWith("ext.");
            const dynamicAction = automation.action.startsWith("ext.");
            if (dynamicEvent && dynamicAction) continue;
            for (const issue of checkAutomation(automation, base).issues) {
              if (
                dynamicEvent &&
                (issue.startsWith(`Event ${automation.event} `) ||
                  issue.includes("has no field "))
              )
                continue;
              if (
                dynamicAction &&
                (issue.startsWith(`Action ${automation.action} `) ||
                  issue.startsWith("Required input "))
              )
                continue;
              ctx.addIssue({
                code: "custom",
                message: `${automation.name}: ${issue}`,
              });
            }
          }
        }),
      });
      const permissionsOf = async (ctx: ActionContext, memberId: string) => {
        const role = await workspaceRole(ctx.tx, ctx.organizationId, memberId);
        return role && grants ? grants[role] : null;
      };
      async function load(ctx: ActionContext) {
        const current = await currentConfiguration(
          ctx.tx,
          ctx.organizationId,
          key,
        );
        return {
          current,
          content: current
            ? AutomationsConfiguration.parse(current.content)
            : empty,
        };
      }
      /** Assign responsibility, then validate against the composition and members. */
      async function preview(
        ctx: ActionContext,
        draft: AutomationsDraft,
      ): Promise<AutomationPreview> {
        const { content: current } = await load(ctx);
        const previous = new Map(current.automations.map((a) => [a.id, a]));
        const content: AutomationsConfiguration = {
          automations: draft.automations.map((a) => {
            const prior = previous.get(a.id);
            // Unchanged rules, or rules someone only disables, keep their
            // responsible member. Any other change makes the publisher responsible.
            const keep =
              !!prior &&
              canonical({ ...prior, enabled: null, responsibleMemberId: null }) ===
                canonical({ ...a, enabled: null, responsibleMemberId: null }) &&
              (a.enabled === prior.enabled || !a.enabled);
            return {
              ...a,
              responsibleMemberId: keep ? prior.responsibleMemberId : ctx.actor.id,
            };
          }),
        };
        const names = new Map(
          (
            await workspaceMemberNames(ctx.tx, ctx.organizationId, [
              ...new Set(content.automations.map((a) => a.responsibleMemberId)),
            ])
          ).map((m) => [m.id, m.name]),
        );
        const orgCatalog = await catalogForOrg(ctx.tx, ctx.organizationId);
        const automations = [];
        for (const a of content.automations) {
          const check = checkAutomation(a, orgCatalog);
          const granted = await permissionsOf(ctx, a.responsibleMemberId);
          const permitted =
            !!check.permission && !!granted?.includes(check.permission);
          const issues = [...check.issues];
          // New or changed rules must be within the publisher's own authority.
          if (
            a.enabled &&
            a.responsibleMemberId === ctx.actor.id &&
            check.permission &&
            !permitted
          )
            issues.push(
              `You do not have ${check.permission}, which ${a.action} requires`,
            );
          automations.push({
            id: a.id,
            name: a.name,
            event: check.event,
            action: check.action,
            conditions: check.conditions,
            input: check.input,
            responsibleMember: {
              id: a.responsibleMemberId,
              name: names.get(a.responsibleMemberId) ?? null,
              permitted,
            },
            issues,
          });
        }
        return {
          valid: automations.every((a) => !a.issues.length),
          content,
          automations,
        };
      }
      async function publish(
        ctx: ActionContext,
        draft: AutomationsDraft,
        expectedRevision: number | null,
        label: string,
      ) {
        const result = await preview(ctx, draft);
        if (!result.valid)
          throw new ActionError(
            "INVALID_INPUT",
            `${label}: ${result.automations
              .flatMap((a) => a.issues.map((i) => `${a.name}: ${i}`))
              .slice(0, 5)
              .join("; ")}`,
          );
        return publishConfiguration(
          ctx,
          bus,
          key,
          SCHEMA_VERSION,
          result.content,
          expectedRevision,
        );
      }

      actions.register("automations", {
        name: "automations.configuration.get",
        description:
          "Read the published automations, revision history, run counts and responsible members.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({ before: z.number().int().positive().optional() }),
        output: AutomationsState,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ before }, ctx) => {
          const { current, content } = await load(ctx);
          const stats = await ctx.tx
            .select({
              automationId: runs.automationId,
              revisionId: runs.revisionId,
              runs: sql<number>`count(*)::int`,
              failures: sql<number>`(count(*) filter (where ${runs.outcome} = 'failed'))::int`,
              lastError: sql<
                string | null
              >`(array_agg(${runs.error} order by ${runs.updatedAt} desc) filter (where ${runs.outcome} = 'failed'))[1]`,
              lastRunAt: sql<string | null>`max(${runs.updatedAt})`,
            })
            .from(runs)
            .where(eq(runs.organizationId, ctx.organizationId))
            .groupBy(runs.automationId, runs.revisionId)
            .limit(500);
          return {
            current,
            content,
            history: await configurationHistory(
              ctx.tx,
              ctx.organizationId,
              key,
              50,
              before,
            ),
            stats: stats.map((s) => ({
              ...s,
              lastRunAt: s.lastRunAt ? new Date(s.lastRunAt).toISOString() : null,
            })),
            members: await workspaceMemberNames(ctx.tx, ctx.organizationId),
          };
        },
      });
      actions.register("automations", {
        name: "automations.catalog",
        description:
          "List the typed events and public actions an automation may use in this installation.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({}),
        output: AutomationCatalog,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async (_input, ctx) =>
          catalogForOrg(ctx.tx, ctx.organizationId),
      });
      actions.register("automations", {
        name: "automations.run.list",
        description: "Read recent automation runs, newest first. Does not run anything.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({ automationId: z.uuid().optional() }),
        output: z.array(AutomationRun),
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ automationId }, ctx) => {
          const rows = await ctx.tx
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.organizationId, ctx.organizationId),
                automationId ? eq(runs.automationId, automationId) : undefined,
              ),
            )
            .orderBy(desc(runs.updatedAt), desc(runs.id))
            .limit(50);
          return rows.map((r) => ({
            ...r,
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
          }));
        },
      });
      actions.register("automations", {
        name: "automations.configuration.preview",
        description:
          "Validate unpublished automations: which events, actions and fields resolve and who is responsible. Publishes nothing.",
        permission: "configuration:publish",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: AutomationsDraft,
        output: AutomationPreview,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: (draft, ctx) => preview(ctx, draft),
      });
      actions.register("automations", {
        name: "automations.configuration.publish",
        description:
          "Publish an immutable automations revision. New or changed rules run with the publisher's current permissions.",
        permission: "configuration:publish",
        mutation: true,
        riskTier: "admin",
        input: PublishAutomations,
        output: ConfigurationRevision,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: ({ content, expectedRevision }, ctx) =>
          publish(ctx, content, expectedRevision, "Automations are not valid"),
      });
      actions.register("automations", {
        name: "automations.configuration.revert",
        description:
          "Publish an earlier automations revision as a new revision after checking it against this installation.",
        permission: "configuration:publish",
        mutation: true,
        riskTier: "admin",
        input: RevertAutomations,
        output: ConfigurationRevision,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ revisionId, expectedRevision }, ctx) => {
          const previous = await configurationRevision(
            ctx.tx,
            ctx.organizationId,
            key,
            revisionId,
          );
          const parsed = AutomationsConfiguration.safeParse(previous.content);
          if (!parsed.success)
            throw new ActionError(
              "INVALID_INPUT",
              "That revision does not match the current automations schema",
            );
          return publish(
            ctx,
            {
              automations: parsed.data.automations.map(
                ({ responsibleMemberId: _, ...draft }) => draft,
              ),
            },
            expectedRevision,
            "That revision is not compatible with this installation",
          );
        },
      });
      actions.register("automations", {
        name: "automations.dispatch.match",
        description:
          "Worker only: select the published automations an event triggers and the responsible members' current grants.",
        permission: "automations:run",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: DispatchInput,
        output: Planned,
        authorize: async (_, ctx) => service(ctx),
        handler: async (event, ctx) => {
          const { current, content } = await load(ctx);
          if (!current) return [];
          const planned: z.infer<typeof Planned> = [];
          let orgCatalog: AutomationCatalog | undefined;
          for (const a of content.automations) {
            if (!a.enabled || a.event !== event.type) continue;
            if (!matches(a.conditions, event.payload)) continue;
            // A later revision may carry the same rule; one success per event is enough.
            const [done] = await ctx.tx
              .select({ id: runs.id })
              .from(runs)
              .where(
                and(
                  eq(runs.organizationId, ctx.organizationId),
                  eq(runs.automationId, a.id),
                  eq(runs.eventId, event.id),
                  eq(runs.outcome, "succeeded"),
                ),
              )
              .limit(1);
            if (done) continue;
            orgCatalog ??= await catalogForOrg(ctx.tx, ctx.organizationId);
            const action = orgCatalog.actions.find((x) => x.name === a.action);
            const granted = await permissionsOf(ctx, a.responsibleMemberId);
            const invalidExternalAction =
              a.action.startsWith("ext.") && !parseExternalToolAction(a.action);
            const blocked = invalidExternalAction
              ? `External tool action ${a.action} is not valid`
              : !action
                ? `Action ${a.action} is not available in this installation`
                : !granted
                  ? "The responsible member no longer has workspace access"
                  : !granted.includes(action.permission)
                    ? `The responsible member no longer has ${action.permission}`
                    : null;
            planned.push({
              automationId: a.id,
              revisionId: current.id,
              name: a.name,
              action: a.action,
              input: mapInput(a.input, event.payload),
              responsibleMemberId: a.responsibleMemberId,
              permissions: blocked ? [] : [...granted!],
              blocked,
            });
          }
          return planned;
        },
      });
      actions.register("automations", {
        name: "automations.run.record",
        description: "Worker only: record the outcome of one automation run for one event.",
        permission: "automations:run",
        mutation: true,
        riskTier: "admin",
        input: RecordInput,
        output: z.object({ recorded: z.literal(true) }),
        authorize: async (_, ctx) => service(ctx),
        handler: async (run, ctx) => {
          await ctx.tx
            .insert(runs)
            .values({ ...run, organizationId: ctx.organizationId, id: randomUUID() })
            .onConflictDoUpdate({
              target: [
                runs.organizationId,
                runs.automationId,
                runs.revisionId,
                runs.eventId,
              ],
              set: {
                outcome: run.outcome,
                error: run.error,
                attempts: sql`${runs.attempts} + 1`,
                updatedAt: sql`now()`,
              },
            });
          return { recorded: true as const };
        },
      });

      const handleEvent = async (event: EventEnvelope) => {
        // No chaining: effects of an automation never trigger another.
        if (event.actor.kind === "user" && event.actor.automation) return;
        const worker: Principal = {
          organizationId: event.organizationId,
          actor: { kind: "service", id: serviceId },
          permissions: ["automations:run"],
        };
        const planned = Planned.parse(
          await execute(
            "automations.dispatch.match",
            { id: event.id, type: event.type, payload: event.payload },
            worker,
          ),
        );
        for (const run of planned) {
          let error = run.blocked;
          let retry: unknown;
          if (!error)
            try {
              if (
                run.action.startsWith("ext.") &&
                !parseExternalToolAction(run.action)
              ) {
                throw new ActionError(
                  "INVALID_INPUT",
                  `Invalid external tool action: ${run.action}`,
                );
              }
              const call = buildAutomationExecutionCall({
                action: run.action,
                input: run.input,
                ruleName: run.name,
              });
              await execute(
                call.action,
                call.input,
                {
                  organizationId: event.organizationId,
                  actor: {
                    kind: "user",
                    id: run.responsibleMemberId,
                    automation: { id: run.automationId, revisionId: run.revisionId },
                  },
                  permissions: run.permissions,
                },
                automationRetryKey(run.automationId, run.revisionId, event.id),
              );
            } catch (cause) {
              error = sanitize(cause);
              // Rule and permission failures are final. Anything else is
              // retried by the outbox's own policy; the retry key prevents duplicates.
              if (!(cause instanceof ActionError || cause instanceof z.ZodError))
                retry = cause;
            }
          await execute(
            "automations.run.record",
            {
              automationId: run.automationId,
              revisionId: run.revisionId,
              eventId: event.id,
              eventType: event.type,
              action: run.action,
              responsibleMemberId: run.responsibleMemberId,
              outcome: error ? "failed" : "succeeded",
              error,
            },
            worker,
            randomUUID(),
          );
          if (retry) throw retry;
        }
      };

      const types = new Set(
        definitions
          .map((d) => d.type)
          .filter(
            (type) => !type.startsWith("automations.") && !type.startsWith("ext."),
          ),
      );
      for (const type of types) bus.subscribe(type, handleEvent);
      // Dynamic inbound webhook events emitted by installed integration packs (ADR 0070).
      bus.subscribe("ext.*", handleEvent);
    },
  };
}
