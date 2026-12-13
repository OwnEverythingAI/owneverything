import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";

export async function migrateBroadcasts(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "broadcasts",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
