import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateInbox(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "inbox",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
