import { appIdForPlugin } from "@owneverything/contracts";
import type { PluginRegistry } from "./registry.ts";

/**
 * A request a member's own AI client can start from (ADR 0074): what the
 * member wants, in their words, and which of this installation's tools carry
 * it out. One definition serves two places. The server offers it as an MCP
 * prompt on Personal AI Connections, where a client lists it as a command; the
 * web app copies the same text from its "Ask your AI" block. A prompt holds no
 * authority: the tools it names still check the member's permissions.
 *
 * Keep it short. What a tool takes belongs in that tool's description and
 * input schema, which the client always has; a prompt only says where to start.
 */
export interface AgentPrompt {
  /** Dotted and unique, starting with the plugin's name: `crm.addRecords`. */
  readonly name: string;
  /** Names the prompt in a client's picker, such as "Add CRM records". */
  readonly title: string;
  /** One sentence on what the AI client will do. */
  readonly description: string;
  /** Offered only to members who hold this permission, which the plugin declares. */
  readonly permission: string;
  /** The whole prompt for what the member asked. `request` may be empty. */
  render(request: string): string;
}

/**
 * The usual prompt: the task, what the member wants, then how to do it.
 * `how` names MCP tools as a client sees them, with `_` for each `.`.
 */
export function agentPrompt(definition: {
  name: string;
  title: string;
  description: string;
  permission: string;
  /** One sentence naming the work: "Create an automation in OwnEverything." */
  task: string;
  /** Where to start and what to report back, in a sentence or two. */
  how: string;
}): AgentPrompt {
  const { task, how, ...prompt } = definition;
  return {
    ...prompt,
    render(request) {
      const asked = request.trim();
      return [
        task,
        asked ? `What I want: ${asked}` : "Ask me what I want before you start.",
        how,
      ].join("\n\n");
    },
  };
}

export interface RegisteredAgentPrompt extends AgentPrompt {
  readonly plugin: string;
}

const NAME = /^[a-z][a-z0-9-]*(\.[A-Za-z][A-Za-z0-9]*)+$/;

/** Prompts the composed plugins offer, in registration order. */
export class AgentPromptRegistry {
  readonly #plugins: PluginRegistry;
  readonly #prompts = new Map<string, RegisteredAgentPrompt>();
  constructor(plugins: PluginRegistry) {
    this.#plugins = plugins;
  }
  register(plugin: string, prompt: AgentPrompt) {
    const manifest = this.#plugins.get(plugin);
    if (
      !manifest ||
      !NAME.test(prompt.name) ||
      !prompt.name.startsWith(`${plugin}.`) ||
      this.#prompts.has(prompt.name) ||
      !prompt.title.trim() ||
      !prompt.description.trim() ||
      !manifest.permissions.includes(prompt.permission)
    )
      throw new Error(`Invalid agent prompt: ${plugin}:${prompt.name}`);
    this.#prompts.set(prompt.name, { ...prompt, plugin });
  }
  list(): RegisteredAgentPrompt[] {
    return [...this.#prompts.values()];
  }
}

/** The prompts one member may use: their permission held and their app enabled. */
export function agentPromptsFor(
  prompts: readonly RegisteredAgentPrompt[],
  permissions: readonly string[],
  enabledAppIds?: readonly string[],
): RegisteredAgentPrompt[] {
  const enabled = enabledAppIds ? new Set(enabledAppIds) : null;
  return prompts.filter((prompt) => {
    const appId = appIdForPlugin(prompt.plugin);
    if (enabled && appId !== null && !enabled.has(appId)) return false;
    return permissions.includes(prompt.permission);
  });
}
