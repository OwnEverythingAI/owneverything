# @owneverything/mod-remote-plugins

Remote plugins for OwnEverything ([ADR 0044](../../docs/adr/0044-remote-plugins-and-execution-gateway.md)):
code that runs outside the application process, with no database connection
and no application credentials, and changes the workspace only through the
actions its reviewed manifest declares.

- `.` — the manifest and typed events.
- `./server` — `createRemotePluginsServerPlugin({ rolePermissions })`: manifest
  registration and review, durable runs, and the worker actions.
- `./worker` — `runRemotePluginsOnce(runtime, organizationId, adapter, { gatewayUrl })`.
- `./local` — `localSubprocessRuntimePlugin({ artifacts })`, a development
  adapter that runs plugins as child processes. **It is not isolation.**
- `./gateway-client` — a dependency-free `callGatewayTool` for JavaScript plugins.
- `./web` — the Remote Plugins page.

See [docs/remote-plugins.md](../../docs/remote-plugins.md) for the protocol,
how to write a plugin in any language, the runtime adapters and the security
boundary.

```sh
pnpm --filter @owneverything/mod-remote-plugins test
```
