import { createPlatform } from "../server/platform.ts";
import type { ServerHost } from "../server/host.ts";

/** Local operator entry point. Not an HTTP endpoint or an authentication mechanism. */
export async function runActionsCli(
  host: ServerHost,
  args: readonly string[] = process.argv.slice(2),
) {
  const url = process.env["DATABASE_URL"];
  if (!url)
    throw new Error("Set DATABASE_URL to an explicitly selected database");
  const platform = createPlatform(url, host.plugins);
  try {
    const command = args[0];
    if (command === "migrate") {
      await platform.migrate();
      console.log(JSON.stringify({ migrated: true }));
    } else if (command === "describe") {
      console.log(
        JSON.stringify(
          {
            actions: platform.actions.describe(),
            attributes: platform.attributes.describe(),
          },
          null,
          2,
        ),
      );
    } else if (command === "execute") {
      const organizationId = process.env["OWNEVERYTHING_ORGANIZATION_ID"];
      const actorId = process.env["OWNEVERYTHING_ACTOR_ID"];
      const permissions = process.env["OWNEVERYTHING_PERMISSIONS"]
        ?.split(",")
        .filter(Boolean);
      const name = args[1];
      if (!organizationId || !actorId || !permissions?.length || !name)
        throw new Error(
          "Set OWNEVERYTHING_ORGANIZATION_ID, OWNEVERYTHING_ACTOR_ID, OWNEVERYTHING_PERMISSIONS and provide an action name",
        );
      // JSON on stdin avoids storing record contents in shell history.
      let text = "";
      for await (const chunk of process.stdin) {
        text += chunk;
        if (text.length > 1_000_000) throw new Error("Input exceeds 1 MB");
      }
      const result = await platform.runtime.execute(
        name,
        JSON.parse(text),
        { organizationId, actor: { kind: "service", id: actorId }, permissions },
        process.env["OWNEVERYTHING_IDEMPOTENCY_KEY"],
      );
      console.log(JSON.stringify(result));
    } else
      throw new Error(
        "Usage: pnpm crm migrate | describe | execute <action> (JSON via stdin)",
      );
  } finally {
    await platform.close();
  }
}
