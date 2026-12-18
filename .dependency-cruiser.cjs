/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  // Enforces ADR 0002 (module isolation). `pnpm check:boundaries` runs this.
  forbidden: [
    {
      name: 'example-plugins-use-public-contracts',
      severity: 'error',
      comment: 'Packaged plugin runtime uses only core and contracts; tests may compose modules.',
      from: { path: '^examples/', pathNot: '/test/' },
      to: { path: '^modules/|^packages/(host|testing|mcp)/|@owneverything/(mod-|host|testing|mcp)' },
    },
    {
      name: 'modules-must-not-import-each-other',
      severity: 'error',
      comment: 'ADR 0002: modules talk only through core and contracts.',
      from: { path: '^modules/([^/]+)/' },
      to: { path: '^modules/', pathNot: '^modules/$1/' },
    },
    {
      name: 'modules-must-not-import-module-packages',
      severity: 'error',
      comment: 'ADR 0002: a module may not depend on another @owneverything module package.',
      from: { path: '^modules/' },
      to: { dependencyTypes: ['npm', 'npm-dev', 'npm-peer'], path: '^node_modules/@owneverything/mod-' },
    },
    {
      name: 'modules-must-not-import-cloud',
      severity: 'error',
      comment: 'Apache 2.0 hygiene: modules must never import @owneverything/cloud.',
      from: { path: '^modules/' },
      to: { path: '@owneverything/cloud|^packages/cloud/' },
    },
    {
      name: 'modules-must-not-import-host',
      severity: 'error',
      comment: 'ADR 0002 and 0013: modules depend only on core and contracts, never on the host shell.',
      from: { path: '^modules/' },
      to: { path: '^packages/host/|@owneverything/host' },
    },
    {
      name: 'core-must-not-import-modules',
      severity: 'error',
      comment: 'ADR 0002: core knows nothing about specific capabilities.',
      from: { path: '^packages/core/' },
      to: { path: '^modules/|@owneverything/mod-' },
    },
    {
      name: 'contracts-must-be-leaf',
      severity: 'error',
      comment: 'ADR 0002: contracts depend on nothing else in this repo.',
      from: { path: '^packages/contracts/' },
      to: { path: '^packages/core/|^modules/|^apps/|@owneverything/(core|mod-)' },
    },
    {
      name: 'host-must-not-import-modules',
      severity: 'error',
      comment: 'ADR 0013: the host is composed by an app; it never chooses modules itself.',
      from: { path: '^packages/host/' },
      to: { path: '^modules/|@owneverything/mod-' },
    },
    {
      name: 'platform-must-not-import-apps-or-templates',
      severity: 'error',
      comment: 'ADR 0013: apps and customer templates compose the platform, never the reverse.',
      from: { path: '^(packages|modules)/' },
      to: { path: '^(apps|templates)/' },
    },
    {
      name: 'modules-must-not-import-postgres-outbox',
      severity: 'error',
      comment: 'ADR 0004: modules use the EventBus interface, never the implementation.',
      from: { path: '^modules/' },
      to: { path: '^packages/core/src/events/postgres-outbox' },
    },
    {
      name: 'modules-must-not-import-core-auth',
      severity: 'error',
      comment:
        'ADR 0014: authentication tables are core-internal. Modules use the membership helpers from @owneverything/core and workspace.* actions; only the host app may import @owneverything/core/auth*.',
      from: { path: '^modules/' },
      to: { path: '^packages/core/src/auth/' },
    },
    {
      name: 'mcp-must-not-import-modules-or-host',
      severity: 'error',
      comment:
        'ADR 0016: the MCP server depends only on core and contracts and sees modules only through the action registry it is given.',
      from: { path: '^packages/mcp/' },
      to: { path: '^modules/|^packages/host/|@owneverything/(mod-|host|web)' },
    },
    {
      name: 'ui-must-be-browser-leaf',
      severity: 'error',
      comment: 'ADR 0002 & ADR 0065: @owneverything/ui is a pure browser leaf package and may import only @owneverything/contracts (never core, modules, host, mcp, testing, or apps).',
      from: { path: '^packages/ui/' },
      to: { path: '^(modules|apps|templates|examples|deploy)/|^packages/(core|host|mcp|testing)/|@owneverything/(core|mod-|host|mcp|testing|web)' },
    },
    {
      name: 'only-operator-scripts-and-the-mcp-route-import-mcp',
      severity: 'error',
      comment:
        'ADRs 0016, 0039, 0062, and 0070: the MCP server, OAuth 2.1, and OIDC IdP endpoints are optional. Only an app or customer repository scripts/ entry point, its MCP server, MCP OAuth, and OIDC routes and tests import @owneverything/mcp; modules, core, contracts, the host, and other app or template src/ (browser and web-server code) must not.',
      from: {
        path: '^(modules/|packages/(core|contracts|host|ui)/|apps/[^/]+/src/|templates/[^/]+/src/)',
        pathNot:
          '^(apps|templates)/[^/]+/src/routes/(api\\.mcp(\\.oauth\\.(authorize|register|token))?|api\\.oidc\\.userinfo|\\[\\.\\]well-known\\.(oauth-(protected-resource(\\.\\$)?|authorization-server)|openid-configuration|jwks\\[\\.\\]json))\\.ts$|\\.test\\.tsx?$',
      },
      to: { path: '^packages/mcp/|@owneverything/mcp' },
    },
    {
      name: 'only-tests-may-import-the-test-harness',
      severity: 'error',
      comment: 'ADR 0003: @owneverything/testing is for tests. Production code in modules, core, contracts, host, ui and mcp never imports it.',
      from: { path: '^(modules|packages/(core|contracts|host|mcp|ui))/', pathNot: '\\.test\\.tsx?$' },
      to: { path: '^packages/testing/|@owneverything/testing' },
    },
    {
      name: 'test-harness-must-not-import-modules',
      severity: 'error',
      comment: 'The harness builds on core, contracts and the host server entry only; tests choose modules themselves.',
      from: { path: '^packages/testing/' },
      to: { path: '^modules/|@owneverything/mod-' },
    },
    {
      name: 'test-harness-must-not-import-browser-host-code',
      severity: 'error',
      comment: 'The harness is server-only: it may import @owneverything/host/server and /cli, never the web shell.',
      from: { path: '^packages/testing/' },
      to: { path: '^packages/host/src/|^packages/ui/|@owneverything/ui', pathNot: '^packages/host/src/(server|cli)/' },
    },
    {
      name: 'deploy-programs-are-standalone',
      severity: 'error',
      comment:
        'ADR 0037: infrastructure programs under deploy/ provision an installation from its release images; they never import application code.',
      from: { path: '^deploy/' },
      to: { path: '^(packages|modules|apps|templates|examples)/|@owneverything/(?!deploy-)' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: {
      path: '(^|/)(\\.output|\\.output-migrate|dist-local-web|dist-sidecar|src-tauri/target|dist)(/|$)',
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.tsx', '.js', '.jsx'],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
