import { z } from "zod";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "../db/index.ts";

export interface ConfigurationDefinition {
  key: string;
  schemaVersion: number;
  schema: z.ZodType;
  /** Pure conversion to the current schema. Called during preflight, before any DDL. */
  migrate?: (content: unknown, fromVersion: number) => unknown;
  /**
   * One revision history per owned record (ADR 0046). Revisions are stored
   * under `${key}:${instanceId}`, e.g. one workflow per project; every
   * instance shares the schema, version and migration.
   */
  instances?: boolean;
}
/** The stored key for one instance of an instanced configuration. */
export function configurationInstanceKey(key: string, instanceId: string) {
  return `${key}:${instanceId}`;
}
export class ConfigurationRegistry {
  readonly #definitions = new Map<string, ConfigurationDefinition>();
  register(plugin: string, definition: ConfigurationDefinition) {
    if (
      !definition.key.startsWith(`${plugin}.`) ||
      this.#definitions.has(definition.key) ||
      !Number.isSafeInteger(definition.schemaVersion) ||
      definition.schemaVersion < 1
    )
      throw new Error(`Invalid configuration definition: ${definition.key}`);
    this.#definitions.set(definition.key, definition);
  }
  describe() {
    return Object.fromEntries(
      [...this.#definitions].map(([key, d]) => [
        key,
        {
          schemaVersion: d.schemaVersion,
          ...(d.instances ? { instances: true } : {}),
          schema: z.toJSONSchema(d.schema, { io: "input" }),
        },
      ]),
    );
  }
  /** Old history stays immutable. Unknown/invalid current configurations block the entire job. */
  async plan(db: DbExecutor, enabledPlugins?: readonly string[]) {
    const [table] = await db.execute(
      sql`select to_regclass('public.configuration_revisions') as name`,
    );
    if (!table?.["name"]) return [];
    const rows = await db.execute(
      sql`select distinct on (organization_id, key) * from configuration_revisions order by organization_id, key, revision desc`,
    );
    return rows.flatMap((row) => {
      const stored = String(row["key"]);
      const separator = stored.indexOf(":");
      const instanced =
        separator > 0 ? this.#definitions.get(stored.slice(0, separator)) : undefined;
      const definition =
        this.#definitions.get(stored) ??
        (instanced?.instances ? instanced : undefined);
      if (
        !definition &&
        enabledPlugins &&
        !enabledPlugins.includes(String(row["key"]).split(".")[0]!)
      )
        return [];
      if (!definition)
        throw new Error(`Unknown current configuration: ${row["key"]}`);
      const fromVersion = Number(row["schema_version"]);
      let content = row["content"];
      if (fromVersion !== definition.schemaVersion) {
        if (fromVersion > definition.schemaVersion || !definition.migrate)
          throw new Error(
            `No configuration migration for ${definition.key} schema ${fromVersion}`,
          );
        content = definition.migrate(content, fromVersion);
      }
      content = definition.schema.parse(content);
      return fromVersion === definition.schemaVersion
        ? []
        : [
            {
              organizationId: String(row["organization_id"]),
              key: stored,
              expectedRevision: Number(row["revision"]),
              schemaVersion: definition.schemaVersion,
              content,
            },
          ];
    });
  }
}
