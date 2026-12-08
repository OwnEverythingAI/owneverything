import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateSupport(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "support",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
