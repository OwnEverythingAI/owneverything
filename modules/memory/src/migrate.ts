import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateMemory(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "memory",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
