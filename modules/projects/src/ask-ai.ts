import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Planning projects and adding tasks with a member's own AI client (ADR 0074).
 * The server offers these prompts over MCP and the app copies the same text.
 */
export const planProjectPrompt = agentPrompt({
  name: "projects.planProject",
  title: "Plan a project",
  description:
    "Creates a project with its first tasks from a goal, a brief or notes you give it.",
  permission: "project:write",
  task: "Set up a project in OwnEverything Projects.",
  how: "Create it with projects_project_create, which also takes its first tasks, and add any more with projects_task_create. projects_workflow_get lists the task statuses. Tell me the project and the tasks you created.",
});

export const addTasksPrompt = agentPrompt({
  name: "projects.addTasks",
  title: "Add tasks",
  description:
    "Adds the tasks you describe or paste to a project, with owners, priorities and due dates where you give them.",
  permission: "project:write",
  task: "Add tasks to OwnEverything Projects.",
  how: "Find the project with projects_project_search, then create each task with projects_task_create. projects_workflow_get lists the statuses and workspace_member_list the people who can be assigned. Tell me the tasks you created.",
});

export const prompts = [planProjectPrompt, addTasksPrompt];

export const projectExamples = [
  "Plan a website relaunch: a project with tasks for copy, design, build and launch.",
  "Turn the brief I paste next into a project with a task for each deliverable.",
] as const;

export const taskExamples = [
  "Add a task to renew the domain, due on the 1st, assigned to me.",
  "Add a task for each action item in the notes I paste next.",
] as const;
