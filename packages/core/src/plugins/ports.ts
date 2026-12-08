import type { PortDefinition } from "@owneverything/contracts";
import type { PluginRegistry } from "./registry.ts";

/**
 * Adapters provided by installed plugins (ADR 0023). One adapter per port; a
 * customer swaps a vendor by composing a different adapter plugin. Consumers
 * resolve at call time, never during `install`, so plugin order is irrelevant.
 */
export class PortRegistry {
  readonly #adapters = new Map<string, { plugin: string; adapter: unknown }>();
  readonly plugins: PluginRegistry;
  constructor(plugins: PluginRegistry) {
    this.plugins = plugins;
  }
  provide<A>(plugin: string, port: PortDefinition<A>, adapter: A): void {
    if (!this.plugins.get(plugin)?.provides?.includes(port.key))
      throw new Error(`Undeclared port: ${port.key}`);
    const existing = this.#adapters.get(port.key);
    if (existing)
      throw new Error(
        `Port "${port.key}" is already provided by "${existing.plugin}"`,
      );
    this.#adapters.set(port.key, { plugin, adapter });
  }
  /** Undefined means the capability is not configured in this installation. */
  get<A>(port: PortDefinition<A>): A | undefined {
    return this.#adapters.get(port.key)?.adapter as A | undefined;
  }
  describe() {
    return [...this.#adapters].map(([key, { plugin }]) => ({ key, plugin }));
  }
}
