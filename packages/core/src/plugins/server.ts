import type { ConfigurationRegistry } from "../configuration/registry.ts";
import type { PluginManifest } from "@owneverything/contracts";
import type { ActionRegistry, AttributeRegistry } from "../actions/registry.ts";
import type { Db } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import type { ActionRuntime } from "../actions/runtime.ts";
import type { PortRegistry } from "./ports.ts";
import type { AgentPromptRegistry } from "./prompts.ts";
import type { ScheduledJobRegistry } from "./schedules.ts";
import type { WorkerLoopRegistry } from "./workers.ts";

/** Trusted, build-time code. Installation is not a security sandbox. */
export interface ServerPlugin {
  readonly manifest: PluginManifest;
  install(context: {
    actions: ActionRegistry;
    configurations: ConfigurationRegistry;
    attributes: AttributeRegistry;
    bus: EventBus;
    /** Event subscribers call actions with a host-trusted service principal. */
    execute: ActionRuntime["execute"];
    /** Provide adapters for declared ports; resolve adapters at call time (ADR 0023). */
    ports: PortRegistry;
    /**
     * Periodic actions run by the outbox worker (ADR 0053). Optional so hand-built
     * install contexts keep working; hosts created by `createPlatform` provide it.
     */
    schedules?: ScheduledJobRegistry;
    /**
     * Long-running or polling module worker loops run by the unified worker
     * (`pnpm worker` and embedded mode). Optional so hand-built install contexts keep working.
     */
    workers?: WorkerLoopRegistry;
    /**
     * Requests a member's AI client can start from (ADR 0074), offered as MCP
     * prompts. Optional so hand-built install contexts keep working.
     */
    prompts?: AgentPromptRegistry;
  }): void;
  /** Owned, append-only migrations; composition order is explicit. */
  migrate?(db: Db): Promise<void>;
  /** Drizzle folder for read-only upgrade planning. Required by installation preflight when migrate is present. */
  readonly migrationsFolder?: string;
}
