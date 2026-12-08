import { runActionsCli } from "@owneverything/host/cli";
import { defineServerHost } from "@owneverything/host/server";
import { approvalExample } from "../src/server/customer-plugin.example.ts";
import { serverHost } from "../src/server/workspace.ts";

// OWNEVERYTHING_APPROVAL_EXAMPLE=1 appends the sample policy plugin for local trials.
await runActionsCli(
  process.env["OWNEVERYTHING_APPROVAL_EXAMPLE"] === "1"
    ? defineServerHost({
        ...serverHost,
        plugins: [...serverHost.plugins, approvalExample],
      })
    : serverHost,
);
