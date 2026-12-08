import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateMessaging(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "messaging",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
