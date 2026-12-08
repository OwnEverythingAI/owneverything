import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateDocuments(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "documents",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
