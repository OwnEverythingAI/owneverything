import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createPlatform } from "@owneverything/host/server";
import { captureInstallation, checkUpgrade } from "@owneverything/host/cli";
import { serverHost } from "../src/composition/server.ts";
import { installationOptions } from "../src/composition/installation.ts";

const databaseUrl = process.env["DATABASE_URL"]!;
const platform = createPlatform(databaseUrl, serverHost.plugins);
const statePath = process.env["PROOF_STATE"]!;
try {
  if (process.argv[2] === "before") {
    await platform.migrate();
    const principal = {
      organizationId: randomUUID(),
      actor: { kind: "service" as const, id: "package-proof" },
      permissions: serverHost.rolePermissions.owner,
    };
    const note = await platform.runtime.execute(
      "customer-notes.create",
      { text: "Kept through a platform upgrade" },
      principal,
      "note-1",
    );
    const installation = await captureInstallation(
      serverHost,
      installationOptions,
      databaseUrl,
    );
    assert.equal(installation.hostVersion, "0.5.0");
    assert.equal(
      installation.appliedMigrations["plugin_customer_notes_migrations"]
        ?.length,
      1,
    );
    await writeFile(
      statePath,
      JSON.stringify({ principal, note, installation }),
    );
  } else {
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const report = await checkUpgrade(
      state.installation,
      serverHost,
      installationOptions,
      databaseUrl,
    );
    assert.equal(report.compatible, true, JSON.stringify(report));
    assert.equal(report.from, "0.5.0");
    assert.match(report.to, /^0\.5\.\d+$/);
    await platform.migrate();
    assert.deepEqual(
      await platform.runtime.execute(
        "customer-notes.list",
        {},
        state.principal,
      ),
      [state.note],
    );
    assert.deepEqual(
      await platform.runtime.execute(
        "customer-notes.create",
        { text: state.note.text },
        state.principal,
        "note-1",
      ),
      state.note,
    );
    assert.deepEqual(
      await platform.runtime.execute(
        "customer-notes.list",
        {},
        { ...state.principal, organizationId: randomUUID() },
      ),
      [],
    );
    await assert.rejects(
      platform.runtime.execute(
        "customer-notes.list",
        {},
        { ...state.principal, permissions: [] },
      ),
      /Missing permission/,
    );
    const current = await captureInstallation(
      serverHost,
      installationOptions,
      databaseUrl,
    );
    assert.deepEqual(
      current.appliedMigrations["plugin_customer_notes_migrations"],
      state.installation.appliedMigrations["plugin_customer_notes_migrations"],
    );
    console.log(
      "PASS: package actions, data, isolation, retry receipts and migration history survived the platform upgrade",
    );
  }
} finally {
  await platform.close();
}
