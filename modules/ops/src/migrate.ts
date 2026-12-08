import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateOps(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "ops",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
