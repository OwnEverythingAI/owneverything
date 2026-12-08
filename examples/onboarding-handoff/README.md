# Onboarding handoff example plugin

This independently packaged server plugin posts one immutable onboarding summary
in each explicitly enabled project channel. It uses public events/actions and
has no module imports, owned tables, web bundle or external service dependency.
Its messages appear in the ordinary Messaging UI.

The service ID is `onboarding-handoff`. Requires Projects, Messaging and plugin
API `^0.5.0`. Older platforms fail composition. Channel creation is a human action:
a newly created onboarding project has no channel until someone creates one.
Link the channel to that project, open **Automated posts**, enter
`onboarding-handoff`, and choose **Allow automated posts**. Only the channel
owner can enable it. Private and workspace channels are supported, never DMs.
Existing onboarding is caught up when enabled. Ordinary projects are ignored.

The handoff includes the saved template name, description, task count, the first
eight task titles and template version. It omits deal value, documents and
mentions. It does not read message history. Review the template content before
choosing a workspace-wide channel. Editing a project or re-enabling a grant does
not regenerate an already delivered handoff. Revoke access to stop future posts;
existing messages remain. Removing/demoting the channel owner also suspends
posting; review grants before restoring their membership.

## Develop and verify

From this platform repository:

```sh
pnpm install --frozen-lockfile
pnpm --filter @example/onboarding-handoff typecheck
DATABASE_URL=postgres://.../owneverything_test pnpm --filter @example/onboarding-handoff test
pnpm --filter @example/onboarding-handoff pack --pack-destination /absolute/artifacts
```

The `test/` directory is authoring evidence, not a runtime dependency. The shipped
archive exports TypeScript source, consumed by the supported tsx/Vite toolchain.
Its runtime uses core/contracts peers and Zod only. When moving to an independent
authoring repository, replace workspace devDependencies with pinned platform
archives from a standalone distribution, and use a local TypeScript config
instead of the monorepo `extends`. Retain tests and the lockfile in that repo.
See `AGENT_BRIEF.md` for a reusable request-to-delivery checklist.

## Install

Prepare an installation with Projects and Messaging in its normal base
composition. Copy the reviewed archive to `vendor/onboarding-handoff.tgz`,
compute `shasum -a 256 vendor/onboarding-handoff.tgz`, and add this entry to
`plugins.json.plugins`:

```json
{
  "package": "@example/onboarding-handoff",
  "name": "onboarding-handoff",
  "version": "1.0.0",
  "archive": "vendor/onboarding-handoff.tgz",
  "sha256": "REPLACE_WITH_SHA256",
  "web": false,
  "grants": {}
}
```

Run `pnpm plugins prepare /absolute/new-candidate`. Test the candidate with a
disposable database; then use the platform's installation preflight/migration
and deployment runbook. Do not grant its service permissions to browser roles.
The subscriber constructs its own narrowly scoped service principal. There is
no user credential or fake human account to provision.

For rollback, revoke the channel grant to stop new handoffs. Keep the installed
archive and database intact. Do not remove a migration or delete receipts;
restoring a previous backup requires the normal maintenance procedure.
