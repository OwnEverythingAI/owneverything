import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";

export async function migrateBilling(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "billing",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
