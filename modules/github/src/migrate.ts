import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateGitHub(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "github",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
