import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";
export async function migrateCalendar(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "calendar",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
