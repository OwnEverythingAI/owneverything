import { fileURLToPath } from "node:url";
import { migratePlugin, type Db } from "@owneverything/core";

export async function migrateOutbound(db: Db): Promise<void> {
  await migratePlugin(
    db,
    "outbound",
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
}
