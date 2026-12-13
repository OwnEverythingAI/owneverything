import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";

export async function migrateStudio(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "studio",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
