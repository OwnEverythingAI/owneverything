import {
  ProjectSearchResult,
  TaskQueryCursor,
  TaskSearchResult,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { WebSearchContribution } from "@owneverything/core/web";
import { localDate } from "./use-task-query.ts";
import { sentenceCase } from "./workflow-web.ts";

export const taskSearch: WebSearchContribution = {
  key: "tasks",
  title: "Tasks",
  permission: "project:read",
  async search({ query, limit, cursor, actions }) {
    const page = TaskSearchResult.parse(
      await actions.execute("projects.task.search", {
        query,
        includeCompleted: true,
        today: localDate(),
        limit,
        ...(cursor
          ? { cursor: TaskQueryCursor.parse(JSON.parse(cursor)) }
          : {}),
      }),
    );
    return {
      rows: page.rows.map((task) => ({
        reference: { module: "projects", type: "task", id: task.id },
        title: task.title,
        description:
          `${task.identifier} · ${task.projectName} · ${task.statusName}${task.dueDate ? ` · Due ${formatDay(task.dueDate)}` : ""}`.slice(
            0,
            500,
          ),
      })),
      nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null,
    };
  },
};

export const projectSearch: WebSearchContribution = {
  key: "projects",
  title: "Projects",
  permission: "project:read",
  async search({ query, limit, cursor, actions }) {
    const page = ProjectSearchResult.parse(
      await actions.execute("projects.project.search", {
        query,
        today: localDate(),
        limit,
        ...(cursor ? { after: cursor } : {}),
      }),
    );
    return {
      rows: page.rows.map((project) => ({
        reference: { module: "projects", type: "project", id: project.id },
        title: project.name,
        description: [
          project.companyName,
          sentenceCase(project.status),
          `${project.completedTasks}/${project.totalTasks} tasks complete`,
          project.overdueTasks ? `${project.overdueTasks} overdue` : null,
        ]
          .filter(Boolean)
          .join(" · ")
          .slice(0, 500),
      })),
      nextCursor: page.nextCursor,
    };
  },
};
