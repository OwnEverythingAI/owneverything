import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateAutomations(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "automations",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
