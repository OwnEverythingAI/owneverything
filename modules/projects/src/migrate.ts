import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateProjects(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "projects",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
