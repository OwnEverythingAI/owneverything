import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateRemotePlugins(db: Db) {
  await migratePlugin(
    db,
    "remote-plugins",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
