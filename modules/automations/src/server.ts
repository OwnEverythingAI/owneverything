import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  configurationHistory,
  configurationRevision,
  createNotifications,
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
  AutomationActionSearch,
  AutomationApprovalPort,
  AutomationCatalog,
  AutomationEventList,
  AutomationList,
  ConfigurationRevision,
  AutomationPreview,
  AutomationRun,
  AutomationsConfiguration,
  AutomationsDraft,
  AutomationsState,
  CreateAutomation,
  DeleteAutomation,
  DeletedAutomation,
  ExternalToolPort,
  PublishAutomations,
  PublishedAutomation,
  RevertAutomations,
  ScheduleStandingPort,
  SearchAutomationActions,
  UpdateAutomation,
  automationsConfigurationKey as key,
  type AutomationDraft,
  type EventDefinition,
  type EventEnvelope,
} from "@owneverything/contracts";
import { createAutomationPrompt } from "./ask-ai.ts";
import { manifest, events, serviceId } from "./index.ts";
import { runs, scheduledJobs, scheduledRuns } from "./schema.ts";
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
  searchCatalogActions,
} from "./rules.ts";

import {
  computeScheduleDefinitionHash,
  installScheduledJobActions,
  nextScheduledJobWakeAt,
  parseGatekeeperOutput,
  registerScheduledJobWorker,
  runScheduledJobsOnce,
  type GatekeeperResult,
} from "./schedules.ts";

export {
  automationDraftFromStarterRecipe,
  buildAutomationExecutionCall,
  buildCatalog,
  checkAutomation,
  computeScheduleDefinitionHash,
  events,
  manifest,
  nextScheduledJobWakeAt,
  parseExternalToolAction,
  parseGatekeeperOutput,
  runScheduledJobsOnce,
  type GatekeeperResult,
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

/** The rule and revision a retry key names; null for a key too long to keep readable. */
export function parseAutomationRetryKey(retryKey: string) {
  const match =
    /^automation:([0-9a-f-]{36}):([0-9a-f-]{36}):(.+)$/i.exec(retryKey);
  return match
    ? { automationId: match[1]!, revisionId: match[2]!, eventId: match[3]! }
    : null;
}
/** What makes a rule the same rule: everything but its name and its switch. */
function ruleDefinition(rule: AutomationsConfiguration["automations"][number]) {
  return canonical({
    event: rule.event,
    conditions: rule.conditions,
    action: rule.action,
    input: rule.input,
    responsibleMemberId: rule.responsibleMemberId,
  });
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

const EXCLUDED_APPROVAL_EVENTS = new Set([
  "workspace.approval.requested",
  "workspace.approval.redraft_requested",
  "workspace.approval.edited",
  "workspace.approval.expired",
]);

export function createAutomationsPlugin(
  options: AutomationsOptions = {},
): ServerPlugin {
  const definitions = (options.events ?? []).filter(
    (d) => !EXCLUDED_APPROVAL_EVENTS.has(d.type),
  );
  const grants = options.rolePermissions;
  return {
    manifest,
    migrate: migrateAutomations,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, configurations, execute, ports, prompts, workers }) {
      prompts?.register("automations", createAutomationPrompt);
      installScheduledJobActions({
        actions,
        ...(grants ? { grants } : {}),
      });
      registerScheduledJobWorker({
        ...(workers ? { workers } : {}),
        ...(grants ? { grants } : {}),
      });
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
            events: dynamicEvents.filter(
              (d) => !EXCLUDED_APPROVAL_EVENTS.has(d.eventType),
            ),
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
      // ADR 0078: before core runs a request a rule left in the Approvals
      // Inbox, it asks whether that rule may still act. Only a rule that is
      // still published, enabled and unchanged since it asked, under a
      // responsible member who still has access, may.
      const evaluateScheduleStanding = async (
        tx: ActionContext["tx"],
        params: {
          organizationId: string;
          scheduleId: string;
          expectedDefinitionHash?: string | null | undefined;
          allowOneShotDisabled?: boolean | undefined;
        },
      ) => {
        const refuse = (reason: string) => ({ ok: false, reason }) as const;
        if (!z.uuid().safeParse(params.scheduleId).success) {
          return refuse("Invalid schedule identifier.");
        }
        const [job] = await tx
          .select()
          .from(scheduledJobs)
          .where(
            and(
              eq(scheduledJobs.organizationId, params.organizationId),
              eq(scheduledJobs.id, params.scheduleId),
            ),
          )
          .limit(1);
        if (!job) {
          return refuse("The scheduled job no longer exists.");
        }
        if (job.pausedAt !== null) {
          return refuse("The scheduled job is paused.");
        }
        if (!job.enabled) {
          let oneShotDispatched = false;
          if (params.allowOneShotDisabled === true && job.scheduleKind === "once") {
            if (job.lastRunAt !== null) {
              oneShotDispatched = true;
            } else {
              const [dispatchedRun] = await tx
                .select({ id: scheduledRuns.id })
                .from(scheduledRuns)
                .where(
                  and(
                    eq(scheduledRuns.organizationId, params.organizationId),
                    eq(scheduledRuns.scheduleId, job.id),
                  ),
                )
                .limit(1);
              oneShotDispatched = Boolean(dispatchedRun);
            }
          }
          if (!oneShotDispatched) {
            return refuse("The scheduled job is disabled.");
          }
        }
        const definitionHash = computeScheduleDefinitionHash(job);
        if (
          params.expectedDefinitionHash &&
          definitionHash !== params.expectedDefinitionHash
        ) {
          return refuse(
            "The scheduled job definition changed after authorization.",
          );
        }
        const role = await workspaceRole(
          tx,
          params.organizationId,
          job.responsibleMemberId,
        );
        if (!role || !grants) {
          return refuse(
            "The schedule's responsible member no longer has workspace access.",
          );
        }
        const memberPermissions = grants[role];
        if (!memberPermissions.includes("configuration:publish")) {
          return refuse(
            "The schedule's responsible member no longer has schedule publish permission.",
          );
        }
        if (
          (job.mode === "agent" || Boolean(job.agentId)) &&
          !memberPermissions.includes("agents:manage")
        ) {
          return refuse(
            "The schedule's responsible member no longer has agents:manage permission.",
          );
        }
        if (
          job.executionTarget === "paired_desktop" &&
          !memberPermissions.includes("automations:paired")
        ) {
          return refuse(
            "The schedule's responsible member no longer has automations:paired permission.",
          );
        }
        return {
          ok: true,
          scheduleId: job.id,
          scheduleDefinitionHash: definitionHash,
          responsibleMemberId: job.responsibleMemberId,
          permissions: memberPermissions,
          agentId: job.agentId ?? null,
        } as const;
      };

      ports?.provide(manifest.name, AutomationApprovalPort, {
        async standing(
          db,
          { organizationId, automationId, retryKey, allowMissingRetryKey },
        ) {
          const tx = db as ActionContext["tx"];
          const refuse = (reason: string) =>
            ({ ok: false, reason: `${reason} Reject the request.` }) as const;
          if (
            allowMissingRetryKey !== true &&
            retryKey &&
            retryKey.startsWith("schedule-agent:")
          ) {
            const scheduleRunId = retryKey.slice("schedule-agent:".length);
            if (
              z.uuid().safeParse(scheduleRunId).success &&
              z.uuid().safeParse(automationId).success
            ) {
              const [runningScheduleRun] = await tx
                .select({ id: scheduledRuns.id })
                .from(scheduledRuns)
                .where(
                  and(
                    eq(scheduledRuns.organizationId, organizationId),
                    eq(scheduledRuns.id, scheduleRunId),
                    eq(scheduledRuns.scheduleId, automationId),
                    eq(scheduledRuns.status, "running"),
                  ),
                )
                .limit(1);
              if (runningScheduleRun) {
                const scheduleStanding = await evaluateScheduleStanding(tx, {
                  organizationId,
                  scheduleId: automationId,
                  allowOneShotDisabled: true,
                });
                if (!scheduleStanding.ok) {
                  return refuse(scheduleStanding.reason);
                }
                return {
                  ok: true,
                  responsibleMemberId: scheduleStanding.responsibleMemberId,
                  permissions: scheduleStanding.permissions,
                  definitionHash: scheduleStanding.scheduleDefinitionHash,
                };
              }
            }
          }
          const current = await currentConfiguration(tx, organizationId, key);
          const rule = current
            ? AutomationsConfiguration.parse(current.content).automations.find(
                (a) => a.id === automationId,
              )
            : undefined;
          if (!current || !rule)
            return refuse("The automation that made this request was removed.");
          if (!rule.enabled)
            return refuse("The automation that made this request is disabled.");
          if (allowMissingRetryKey !== true) {
            const asked = retryKey ? parseAutomationRetryKey(retryKey) : null;
            if (!asked || asked.automationId !== automationId)
              return refuse(
                "This request cannot be matched to the automation that made it.",
              );
            if (asked.revisionId !== current.id) {
              const then = await configurationRevision(
                tx,
                organizationId,
                key,
                asked.revisionId,
              ).catch(() => null);
              const parsed = then
                ? AutomationsConfiguration.safeParse(then.content)
                : null;
              const before = parsed?.success
                ? parsed.data.automations.find((a) => a.id === automationId)
                : undefined;
              if (!before || ruleDefinition(before) !== ruleDefinition(rule))
                return refuse(
                  "The automation changed after it made this request; a later event asks again under the current rule.",
                );
            }
          }
          const role = await workspaceRole(
            tx,
            organizationId,
            rule.responsibleMemberId,
          );
          if (!role || !grants)
            return refuse(
              "The automation's responsible member no longer has workspace access.",
            );
          return {
            ok: true,
            responsibleMemberId: rule.responsibleMemberId,
            permissions: grants[role],
            definitionHash: createHash("sha256")
              .update(ruleDefinition(rule))
              .digest("hex"),
          };
        },
      });
      ports?.provide(manifest.name, ScheduleStandingPort, {
        async standing(
          db,
          {
            organizationId,
            scheduleId,
            expectedDefinitionHash,
            allowOneShotDisabled,
          },
        ) {
          return evaluateScheduleStanding(db as ActionContext["tx"], {
            organizationId,
            scheduleId,
            ...(expectedDefinitionHash !== undefined
              ? { expectedDefinitionHash }
              : {}),
            ...(allowOneShotDisabled !== undefined
              ? { allowOneShotDisabled }
              : {}),
          });
        },
        async verifyPairedRunLease(
          db,
          { organizationId, scheduleRunId, leaseToken, callerUserId },
        ) {
          if (
            !z.uuid().safeParse(scheduleRunId).success ||
            !leaseToken ||
            !callerUserId
          ) {
            return { ok: false };
          }
          const tx = db as ActionContext["tx"];
          const [row] = await tx
            .select({
              runStatus: scheduledRuns.status,
              runLeaseToken: scheduledRuns.leaseToken,
              runLeaseExpiresAt: scheduledRuns.leaseExpiresAt,
              job: scheduledJobs,
            })
            .from(scheduledRuns)
            .innerJoin(
              scheduledJobs,
              and(
                eq(scheduledJobs.organizationId, scheduledRuns.organizationId),
                eq(scheduledJobs.id, scheduledRuns.scheduleId),
              ),
            )
            .where(
              and(
                eq(scheduledRuns.organizationId, organizationId),
                eq(scheduledRuns.id, scheduleRunId),
              ),
            )
            .limit(1);
          if (
            !row ||
            row.runStatus !== "running" ||
            row.runLeaseToken !== leaseToken ||
            !row.runLeaseExpiresAt ||
            Number.isNaN(Date.parse(row.runLeaseExpiresAt)) ||
            Date.parse(row.runLeaseExpiresAt) <= Date.now() ||
            row.job.executionTarget !== "paired_desktop" ||
            row.job.ownerUserId !== callerUserId ||
            row.job.pausedAt !== null
          ) {
            return { ok: false };
          }
          return {
            ok: true,
            scheduleId: row.job.id,
            scheduleDefinitionHash: computeScheduleDefinitionHash(row.job),
          };
        },
        async lookupScheduledRunLineage(db, { organizationId, scheduleRunId }) {
          if (!z.uuid().safeParse(scheduleRunId).success) {
            return null;
          }
          const tx = db as ActionContext["tx"];
          const [row] = await tx
            .select({
              runId: scheduledRuns.id,
              job: scheduledJobs,
            })
            .from(scheduledRuns)
            .innerJoin(
              scheduledJobs,
              and(
                eq(scheduledJobs.organizationId, scheduledRuns.organizationId),
                eq(scheduledJobs.id, scheduledRuns.scheduleId),
              ),
            )
            .where(
              and(
                eq(scheduledRuns.organizationId, organizationId),
                eq(scheduledRuns.id, scheduleRunId),
              ),
            )
            .limit(1);
          if (!row) {
            return null;
          }
          return {
            scheduleId: row.job.id,
            scheduleRunId: row.runId,
            scheduleDefinitionHash: computeScheduleDefinitionHash(row.job),
            responsibleMemberId: row.job.responsibleMemberId,
          };
        },
      });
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

      /**
       * Publish a revision that differs from the current one in a single rule
       * (ADR 0075). Every issue with that rule is named, so a caller that
       * cannot see the editor can correct it.
       */
      async function publishOne(
        ctx: ActionContext,
        automations: AutomationDraft[],
        expectedRevision: number | null,
        changed: { id: string; verb: "published" | "changed" | "removed"; name: string },
      ) {
        const result = await preview(ctx, { automations });
        const own = result.automations.find((a) => a.id === changed.id);
        if (own?.issues.length)
          throw new ActionError(
            "INVALID_INPUT",
            `The automation is not valid: ${own.issues.join("; ")}`,
          );
        if (!result.valid)
          throw new ActionError(
            "CONFLICT",
            `Another automation blocks publishing until it is fixed or removed: ${result.automations
              .flatMap((a) => a.issues.map((i) => `${a.name}: ${i}`))
              .slice(0, 5)
              .join("; ")}`,
          );
        const revision = await publishConfiguration(
          ctx,
          bus,
          key,
          SCHEMA_VERSION,
          result.content,
          expectedRevision,
        );
        // A rule keeps running as this member after the AI session ends, so
        // the member is told where they will see it without that client.
        if (ctx.actor.kind === "user" && ctx.actor.personalAi)
          await createNotifications(actions, ctx, {
            recipientIds: [ctx.actor.id],
            source: "automations",
            kind: `automation.${changed.verb}`,
            title: `${ctx.actor.personalAi.name} ${changed.verb} an automation`.slice(0, 120),
            summary:
              changed.verb === "removed"
                ? `“${changed.name}” no longer runs.`.slice(0, 280)
                : `“${changed.name}” runs with your permissions. Review it in Automations.`.slice(0, 280),
            record: { module: "automations", type: "automation", id: changed.id },
            dedupKey: `automation:${changed.id}:${revision.id}`,
          });
        return { revision, content: result.content };
      }
      const draftsOf = (content: AutomationsConfiguration): AutomationDraft[] =>
        content.automations.map(({ responsibleMemberId: _, ...draft }) => draft);
      /** The published rule a single-rule change names, at the revision its caller read. */
      async function loadOne(ctx: ActionContext, id: string, expectedRevision: number) {
        const { current, content } = await load(ctx);
        if ((current?.revision ?? null) !== expectedRevision)
          throw new ActionError(
            "CONFLICT",
            "Automations changed since you read them. Call automations.automation.list and try again.",
          );
        const rule = content.automations.find((a) => a.id === id);
        if (!rule) throw new ActionError("NOT_FOUND", "No published automation has that ID");
        return { content, rule };
      }

      actions.register("automations", {
        name: "automations.configuration.get",
        description:
          "Read the published automations, revision history, run counts and responsible members, for the editor. An AI client reads automations.automation.list instead.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        personalAiCallable: false,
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
          "List every typed event and public action an automation may use in this installation, for the editor. The list is large; an AI client reads automations.event.list and automations.action.search instead.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        // Several hundred actions with their inputs: more than an AI client can read (ADR 0074).
        personalAiCallable: false,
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
          "Validate a whole unpublished list of automations for the editor: which events, actions and fields resolve and who is responsible. Publishes nothing.",
        permission: "configuration:publish",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        personalAiCallable: false,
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
        name: "automations.event.list",
        description:
          "List the events an automation can react to, each with the fields its conditions and input can read. Start here to build an automation, then find the action with automations.action.search.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({}),
        output: AutomationEventList,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async (_input, ctx) => ({
          events: (await catalogForOrg(ctx.tx, ctx.organizationId)).events,
        }),
      });
      actions.register("automations", {
        name: "automations.action.search",
        description:
          "Find the actions an automation can run, by words from their name or description, with each action's input properties. Actions that change something come first.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: SearchAutomationActions,
        output: AutomationActionSearch,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ query, limit }, ctx) =>
          searchCatalogActions(
            (await catalogForOrg(ctx.tx, ctx.organizationId)).actions,
            query,
            limit,
          ),
      });
      actions.register("automations", {
        name: "automations.automation.list",
        description:
          "List the published automations with who each runs as and its runs and failures in the current revision. Returns the revision to pass when changing or removing one.",
        permission: "automations:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({}),
        output: AutomationList,
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async (_input, ctx) => {
          const { current, content } = await load(ctx);
          const names = new Map(
            (
              await workspaceMemberNames(ctx.tx, ctx.organizationId, [
                ...new Set(content.automations.map((a) => a.responsibleMemberId)),
              ])
            ).map((m) => [m.id, m.name]),
          );
          const stats = current
            ? await ctx.tx
                .select({
                  automationId: runs.automationId,
                  runs: sql<number>`count(*)::int`,
                  failures: sql<number>`(count(*) filter (where ${runs.outcome} = 'failed'))::int`,
                  lastError: sql<
                    string | null
                  >`(array_agg(${runs.error} order by ${runs.updatedAt} desc) filter (where ${runs.outcome} = 'failed'))[1]`,
                })
                .from(runs)
                .where(
                  and(
                    eq(runs.organizationId, ctx.organizationId),
                    eq(runs.revisionId, current.id),
                  ),
                )
                .groupBy(runs.automationId)
            : [];
          const ran = new Map(stats.map((s) => [s.automationId, s]));
          return {
            revision: current?.revision ?? null,
            automations: content.automations.map((a) => ({
              ...a,
              responsibleMemberName: names.get(a.responsibleMemberId) ?? null,
              runs: ran.get(a.id)?.runs ?? 0,
              failures: ran.get(a.id)?.failures ?? 0,
              lastError: ran.get(a.id)?.lastError ?? null,
            })),
          };
        },
      });
      actions.register("automations", {
        name: "automations.automation.create",
        description:
          "Publish one new automation: when its event happens and every condition matches, it runs its action with your current permissions. One event and one action; no branching, chaining, schedules or text templates. Choose the event with automations.event.list and the action with automations.action.search. An invalid rule is refused with every problem named.",
        permission: "configuration:publish",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        // A member's own AI client may publish a rule; an Autonomous Agent may not (ADR 0075).
        personalAiCallable: true,
        input: CreateAutomation,
        output: PublishedAutomation,
        touches: (_input, output) => [
          { module: "automations", type: "automation", id: output.automation.id },
        ],
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async (input, ctx) => {
          const { current, content } = await load(ctx);
          if (content.automations.length >= 50)
            throw new ActionError(
              "INVALID_INPUT",
              "A workspace holds at most 50 automations. Remove one first.",
            );
          const id = randomUUID();
          const published = await publishOne(
            ctx,
            [...draftsOf(content), { id, ...input }],
            current?.revision ?? null,
            { id, verb: "published", name: input.name },
          );
          return {
            revision: published.revision.revision,
            automation: published.content.automations.find((a) => a.id === id)!,
          };
        },
      });
      actions.register("automations", {
        name: "automations.automation.update",
        description:
          "Change one published automation and publish the result. Only the fields you send change; send enabled false to turn it off. A changed rule runs with your current permissions from then on.",
        permission: "configuration:publish",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: true,
        input: UpdateAutomation,
        output: PublishedAutomation,
        touches: (input) => [
          { module: "automations", type: "automation", id: input.id },
        ],
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ id, expectedRevision, ...changes }, ctx) => {
          const { content, rule } = await loadOne(ctx, id, expectedRevision);
          const set = Object.fromEntries(
            Object.entries(changes).filter(([, value]) => value !== undefined),
          );
          const published = await publishOne(
            ctx,
            draftsOf(content).map((a) => (a.id === id ? { ...a, ...set } : a)),
            expectedRevision,
            { id, verb: "changed", name: changes.name ?? rule.name },
          );
          return {
            revision: published.revision.revision,
            automation: published.content.automations.find((a) => a.id === id)!,
          };
        },
      });
      actions.register("automations", {
        name: "automations.automation.delete",
        description:
          "Remove one published automation and publish the result. Its past runs stay in the run log, and an earlier revision can be restored from Publication history in the Automations app.",
        permission: "configuration:publish",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: true,
        input: DeleteAutomation,
        output: DeletedAutomation,
        touches: (input) => [
          { module: "automations", type: "automation", id: input.id },
        ],
        authorize: async (_, ctx) => void (await human(ctx)),
        handler: async ({ id, expectedRevision }, ctx) => {
          const { content, rule } = await loadOne(ctx, id, expectedRevision);
          const published = await publishOne(
            ctx,
            draftsOf(content).filter((a) => a.id !== id),
            expectedRevision,
            { id, verb: "removed", name: rule.name },
          );
          return { revision: published.revision.revision };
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
          if (EXCLUDED_APPROVAL_EVENTS.has(event.type)) return [];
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
        automationCallable: false,
        governanceExcluded: true,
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
        if (EXCLUDED_APPROVAL_EVENTS.has(event.type)) return;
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
