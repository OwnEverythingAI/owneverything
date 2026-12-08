import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateCrm(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "crm",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
