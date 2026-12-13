import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";

export async function migrateCapture(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "capture",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
