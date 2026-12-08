import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateAgents(db: Db) {
  await migratePlugin(
    db,
    "agents",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
