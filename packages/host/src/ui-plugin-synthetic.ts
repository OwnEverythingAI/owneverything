import {
  ProjectRecord,
  TaskRecord,
  type UiPluginCapabilities,
} from "@owneverything/contracts";

/**
 * Deterministic in-memory synthetic fixture store used while previewing an
 * unapproved Runtime UI Plugin draft (ADR 0107). Previewing a draft NEVER
 * executes live server actions or reads real workspace records.
 */
export interface SyntheticUiPluginSession {
  execute(action: string, input: unknown): Promise<unknown>;
}

function isoDaysAgo(daysAgo: number): string {
  const date = new Date(Date.now() - daysAgo * 86_400_000);
  return date.toISOString();
}

function dateOnlyDaysAgo(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function buildSyntheticProject(input: {
  id: string;
  key: string;
  name: string;
  description: string;
}) {
  return ProjectRecord.parse({
    id: input.id,
    key: input.key,
    keyEditable: false,
    name: input.name,
    description: input.description,
    companyId: null,
    ownerId: null,
    status: "active",
    version: 1,
    sourceDealId: null,
    onboarding: null,
  });
}

function buildSyntheticTask(input: {
  id: string;
  projectId: string;
  projectKey: string;
  number: number;
  title: string;
  description?: string;
  status: string;
  statusCategory: "backlog" | "unstarted" | "started" | "completed" | "cancelled";
  priority?: "none" | "low" | "medium" | "high" | "urgent";
}) {
  return TaskRecord.parse({
    id: input.id,
    projectId: input.projectId,
    version: 1,
    number: input.number,
    identifier: `${input.projectKey}-${input.number}`,
    title: input.title,
    description: input.description ?? "Synthetic preview task",
    status: input.status,
    statusCategory: input.statusCategory,
    priority: input.priority ?? "medium",
    assigneeId: null,
    dueDate: null,
    labelIds: [],
    estimate: null,
    parentId: null,
    blockedByIds: [],
    references: [],
    cycleId: null,
    milestoneId: null,
    triageState: null,
  });
}

export function createSyntheticUiPluginSession(
  capabilities: UiPluginCapabilities,
): SyntheticUiPluginSession {
  const grantByAction = new Map(
    capabilities.actions.map((grant) => [grant.action, grant]),
  );

  // Collect explicit non-wildcard projectIds declared across project grants so
  // project-scoped draft previews receive realistic contract-valid fixtures.
  const declaredProjectIds = [
    ...new Set(
      capabilities.actions
        .flatMap((g) => g.projectIds ?? [])
        .filter((id) => id !== "*"),
    ),
  ];

  const defaultProjectSpecs =
    declaredProjectIds.length > 0
      ? declaredProjectIds.map((id, idx) => ({
          id,
          key: `PRJ${idx + 1}`,
          name: `Scoped Project ${idx + 1}`,
          description: "Sample project matching this draft's declared projectIds scope",
        }))
      : [
          {
            id: "11111111-1111-4111-8111-111111111101",
            key: "OPS",
            name: "Core Operations",
            description: "Sample project for synthetic draft preview",
          },
          {
            id: "11111111-1111-4111-8111-111111111102",
            key: "PER",
            name: "Personal Focus",
            description: "Sample personal stream for synthetic draft preview",
          },
        ];

  const syntheticProjects = defaultProjectSpecs.map(buildSyntheticProject);

  const syntheticTasks =
    declaredProjectIds.length > 0
      ? syntheticProjects.flatMap((proj, idx) => [
          buildSyntheticTask({
            id: `22222222-2222-4222-8222-${String(100000000000 + idx * 2 + 1).slice(0, 12)}`,
            projectId: proj.id,
            projectKey: proj.key,
            number: 1,
            title: `Review ${proj.name} priorities`,
            status: "in_progress",
            statusCategory: "started",
            priority: "high",
          }),
          buildSyntheticTask({
            id: `22222222-2222-4222-8222-${String(100000000000 + idx * 2 + 2).slice(0, 12)}`,
            projectId: proj.id,
            projectKey: proj.key,
            number: 2,
            title: `Prepare ${proj.name} milestone update`,
            status: "todo",
            statusCategory: "unstarted",
            priority: "medium",
          }),
        ])
      : [
          buildSyntheticTask({
            id: "22222222-2222-4222-8222-222222222201",
            projectId: syntheticProjects[0]!.id,
            projectKey: "OPS",
            number: 1,
            title: "Review weekly priorities",
            status: "in_progress",
            statusCategory: "started",
            priority: "high",
          }),
          buildSyntheticTask({
            id: "22222222-2222-4222-8222-222222222202",
            projectId: syntheticProjects[0]!.id,
            projectKey: "OPS",
            number: 2,
            title: "Draft customer onboarding note",
            status: "todo",
            statusCategory: "unstarted",
            priority: "medium",
          }),
          buildSyntheticTask({
            id: "22222222-2222-4222-8222-222222222203",
            projectId: syntheticProjects[1]!.id,
            projectKey: "PER",
            number: 1,
            title: "Prepare video outline",
            status: "todo",
            statusCategory: "unstarted",
            priority: "medium",
          }),
          buildSyntheticTask({
            id: "22222222-2222-4222-8222-222222222204",
            projectId: syntheticProjects[1]!.id,
            projectKey: "PER",
            number: 2,
            title: "Archive completed checklist items",
            status: "done",
            statusCategory: "completed",
            priority: "low",
          }),
        ];

  const customRecordsBySlug = new Map<string, Array<Record<string, unknown>>>();

  function ensureCustomRecords(slug: string): Array<Record<string, unknown>> {
    let list = customRecordsBySlug.get(slug);
    if (list) return list;
    const moods = [4, 5, 3, 4, 4, 5, 2, 4, 5, 4, 3, 5, 4, 4];
    list = moods.map((mood, idx) => {
      const dateStr = dateOnlyDaysAgo(idx);
      const meditated = idx % 3 !== 2;
      const workedOut = idx % 2 === 0;
      return {
        id: `33333333-3333-4333-8333-${String(100000000000 + idx).slice(0, 12)}`,
        moduleId: `mod-${slug}`,
        moduleSlug: slug,
        key: `${slug.slice(0, 3).toUpperCase()}-${14 - idx}`,
        title: `Check-in ${dateStr}`,
        description: meditated
          ? "Focused morning session (synthetic sample)."
          : "Busy day — reset tomorrow (synthetic sample).",
        status: mood >= 4 ? "good" : "steady",
        data: {
          date: dateStr,
          mood,
          meditated,
          meditation_minutes: meditated ? 15 : 0,
          worked_out: workedOut,
          workout_note: workedOut ? "Strength & mobility 35m" : "",
        },
        tags: workedOut ? ["workout"] : [],
        sourceLabel: "synthetic-preview",
        sourceUrl: null,
        createdBy: "synthetic-preview",
        version: 1,
        createdAt: isoDaysAgo(idx),
        updatedAt: isoDaysAgo(idx),
      };
    });
    customRecordsBySlug.set(slug, list);
    return list;
  }

  return {
    async execute(action: string, input: unknown): Promise<unknown> {
      const grant = grantByAction.get(action);
      if (!grant) {
        const err = new Error(
          `Action "${action}" is not declared in this draft revision's capabilities`,
        ) as Error & { status?: number };
        err.status = 403;
        throw err;
      }

      const payload =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};

      if (action === "workspace.customModule.get") {
        const slug = String(payload["slug"] ?? "");
        if (!grant.moduleSlugs?.includes(slug)) {
          throw Object.assign(
            new Error(`Module "${slug}" is outside this draft's declared moduleSlugs`),
            { status: 403 },
          );
        }
        return {
          id: `mod-${slug}`,
          slug,
          name: slug
            .split("-")
            .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
            .join(" "),
          singularName: "Entry",
          keyPrefix: slug.slice(0, 3).toUpperCase(),
          description: "Synthetic preview module",
          icon: "chart",
          enabled: true,
          defaultLayout: "cards",
          statusField: null,
          fields: [
            { key: "date", label: "Date", type: "date", required: true, showInCard: true },
            { key: "mood", label: "Mood", type: "number", required: true, showInCard: true },
            { key: "meditated", label: "Meditated", type: "boolean", required: false, showInCard: true },
            { key: "meditation_minutes", label: "Meditation minutes", type: "number", required: false, showInCard: false },
            { key: "worked_out", label: "Worked out", type: "boolean", required: false, showInCard: true },
            { key: "workout_note", label: "Workout note", type: "text", required: false, showInCard: false },
          ],
          agentActions: [],
          playbook: null,
          automationTemplate: null,
          recordCount: ensureCustomRecords(slug).length,
          version: 1,
          createdAt: isoDaysAgo(14),
          updatedAt: isoDaysAgo(0),
        };
      }

      if (action === "workspace.customModule.record.list") {
        const slug = String(payload["moduleSlug"] ?? "");
        if (!grant.moduleSlugs?.includes(slug)) {
          throw Object.assign(
            new Error(`Module "${slug}" is outside this draft's declared moduleSlugs`),
            { status: 403 },
          );
        }
        const limit =
          typeof payload["limit"] === "number" && payload["limit"] > 0
            ? Math.min(100, payload["limit"])
            : 50;
        return ensureCustomRecords(slug).slice(0, limit);
      }

      if (action === "workspace.customModule.record.get") {
        const slug = String(payload["moduleSlug"] ?? "");
        if (!grant.moduleSlugs?.includes(slug)) {
          throw Object.assign(
            new Error(`Module "${slug}" is outside this draft's declared moduleSlugs`),
            { status: 403 },
          );
        }
        const list = ensureCustomRecords(slug);
        const found = list.find(
          (row) => row["id"] === payload["id"] || row["key"] === payload["key"],
        );
        if (!found) {
          throw Object.assign(new Error("Synthetic record not found"), {
            status: 404,
          });
        }
        return found;
      }

      if (action === "workspace.customModule.record.create") {
        const slug = String(payload["moduleSlug"] ?? "");
        if (!grant.moduleSlugs?.includes(slug)) {
          throw Object.assign(
            new Error(`Module "${slug}" is outside this draft's declared moduleSlugs`),
            { status: 403 },
          );
        }
        const list = ensureCustomRecords(slug);
        const now = new Date().toISOString();
        const created = {
          id: `33333333-3333-4333-8333-${String(200000000000 + list.length).slice(0, 12)}`,
          moduleId: `mod-${slug}`,
          moduleSlug: slug,
          key: `${slug.slice(0, 3).toUpperCase()}-${list.length + 1}`,
          title: String(payload["title"] ?? "Synthetic Entry"),
          description: String(payload["description"] ?? ""),
          status: typeof payload["status"] === "string" ? payload["status"] : null,
          data:
            payload["data"] && typeof payload["data"] === "object"
              ? payload["data"]
              : {},
          tags: Array.isArray(payload["tags"]) ? payload["tags"] : [],
          sourceLabel: "synthetic-preview",
          sourceUrl: null,
          createdBy: "synthetic-preview",
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        list.unshift(created);
        return created;
      }

      if (action === "workspace.customModule.record.update") {
        const slug = String(payload["moduleSlug"] ?? "");
        if (!grant.moduleSlugs?.includes(slug)) {
          throw Object.assign(
            new Error(`Module "${slug}" is outside this draft's declared moduleSlugs`),
            { status: 403 },
          );
        }
        const list = ensureCustomRecords(slug);
        const existing = list.find((row) => row["id"] === payload["id"]);
        if (!existing) {
          throw Object.assign(new Error("Synthetic record not found"), {
            status: 404,
          });
        }
        Object.assign(existing, {
          ...(payload["title"] !== undefined ? { title: payload["title"] } : {}),
          ...(payload["description"] !== undefined
            ? { description: payload["description"] }
            : {}),
          ...(payload["status"] !== undefined ? { status: payload["status"] } : {}),
          ...(payload["data"] && typeof payload["data"] === "object"
            ? {
                data: {
                  ...(existing["data"] as Record<string, unknown>),
                  ...(payload["data"] as Record<string, unknown>),
                },
              }
            : {}),
          version: Number(existing["version"] ?? 1) + 1,
          updatedAt: new Date().toISOString(),
        });
        return existing;
      }

      if (action === "projects.project.list") {
        const allowAll = grant.projectIds?.includes("*");
        return allowAll
          ? syntheticProjects
          : syntheticProjects.filter((p) => grant.projectIds?.includes(p.id));
      }

      if (action === "projects.task.list") {
        const allowAll = grant.projectIds?.includes("*");
        const requestedProjectId =
          typeof payload["projectId"] === "string"
            ? payload["projectId"]
            : undefined;
        if (!allowAll && (!requestedProjectId || !grant.projectIds?.includes(requestedProjectId))) {
          throw Object.assign(
            new Error("Task list requires a projectId inside declared projectIds"),
            { status: 403 },
          );
        }
        return syntheticTasks.filter((t) =>
          requestedProjectId ? t["projectId"] === requestedProjectId : true,
        );
      }

      if (action === "projects.task.get") {
        const allowAll = grant.projectIds?.includes("*");
        const found = syntheticTasks.find((t) => t.id === payload["id"]);
        if (!found) return null;
        if (!allowAll && !grant.projectIds?.includes(found.projectId)) {
          throw Object.assign(new Error("Project outside declared projectIds"), {
            status: 403,
          });
        }
        return found;
      }

      if (action === "projects.task.create") {
        const projectId = String(payload["projectId"] ?? syntheticProjects[0]!.id);
        const allowAll = grant.projectIds?.includes("*");
        if (!allowAll && !grant.projectIds?.includes(projectId)) {
          throw Object.assign(new Error("Project outside declared projectIds"), {
            status: 403,
          });
        }
        const project =
          syntheticProjects.find((p) => p.id === projectId) ??
          syntheticProjects[0]!;
        const nextNum = syntheticTasks.length + 1;
        const created = buildSyntheticTask({
          id: `22222222-2222-4222-8222-${String(300000000000 + nextNum).slice(0, 12)}`,
          projectId,
          projectKey: project.key,
          number: nextNum,
          title: String(payload["title"] ?? "Synthetic task"),
          description: String(payload["description"] ?? ""),
          status: String(payload["status"] ?? "todo"),
          statusCategory: "unstarted",
          priority:
            payload["priority"] === "none" ||
            payload["priority"] === "low" ||
            payload["priority"] === "medium" ||
            payload["priority"] === "high" ||
            payload["priority"] === "urgent"
              ? payload["priority"]
              : "medium",
        });
        syntheticTasks.unshift(created);
        return created;
      }

      if (action === "projects.task.update") {
        const allowAll = grant.projectIds?.includes("*");
        const idx = syntheticTasks.findIndex((t) => t.id === payload["id"]);
        if (idx < 0) {
          throw Object.assign(new Error("Synthetic task not found"), {
            status: 404,
          });
        }
        const existing = syntheticTasks[idx]!;
        if (!allowAll && !grant.projectIds?.includes(existing.projectId)) {
          throw Object.assign(new Error("Project outside declared projectIds"), {
            status: 403,
          });
        }
        if (
          typeof payload["expectedVersion"] === "number" &&
          payload["expectedVersion"] !== existing.version
        ) {
          throw Object.assign(
            new Error(
              `Task version conflict (expected ${payload["expectedVersion"]}, current ${existing.version})`,
            ),
            { status: 409 },
          );
        }
        const nextStatus =
          typeof payload["status"] === "string"
            ? payload["status"]
            : existing.status;
        const updated = TaskRecord.parse({
          ...existing,
          ...(typeof payload["title"] === "string"
            ? { title: payload["title"] }
            : {}),
          ...(typeof payload["description"] === "string"
            ? { description: payload["description"] }
            : {}),
          status: nextStatus,
          statusCategory:
            nextStatus === "done"
              ? "completed"
              : nextStatus === "in_progress"
                ? "started"
                : nextStatus === "cancelled"
                  ? "cancelled"
                  : existing.statusCategory,
          version: existing.version + 1,
        });
        syntheticTasks[idx] = updated;
        return updated;
      }

      return null;
    },
  };
}
