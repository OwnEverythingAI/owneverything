// Command-line entry points. Operator CLIs take the server host; the plugin
// scaffold takes the repository layout.
export { runActionsCli } from "./actions.ts";
export { runAuthCli } from "./auth.ts";
export { runWorkerCli } from "./worker.ts";
export { runApiSnapshotCli, type ApiSnapshotOptions } from "./api-snapshot.ts";
export {
  buildApiSurface,
  canonical,
  serializeSurface,
  type ApiSurface,
} from "./api-surface.ts";
export {
  compareSurfaces,
  driftReport,
  isBreakingBump,
  summarizeChanges,
  type ApiChange,
  type ReportOptions,
  type Severity,
} from "./api-compare.ts";
export {
  createPlugin,
  runCreatePluginCli,
  type CreatePluginLayout,
  type CreatedPlugin,
} from "./create-plugin.ts";

export {
  InstallationManifest,
  captureInstallation,
  checkUpgrade,
  installationChecksum,
  installationManifestChecksum,
  runInstallationCli,
  hostVersion,
  type InstallationOptions,
} from "./installation.ts";
export {
  exportInstallation,
  restoreInstallation,
  runBackupCli,
  verifyExport,
} from "./backup.ts";
export {
  ALLOWED_DEPLOY_LICENSES,
  buildCompanionEnv,
  defaultHostPortForApp,
  extractDigestPrefix,
  formatCompanionHeader,
  listDeployablePacks,
  mergeAllowedPrivateHostsEnv,
  parseCompanionHeader,
  parseDotEnv,
  parseStackCliArgs,
  removeAllowedPrivateHostsEnv,
  renderCompanionComposeYaml,
  resolveDeployDir,
  runStackCli,
  stackAdd,
  stackRemove,
  validateDeployBlueprint,
  type CommandRunOptions,
  type CommandRunResult,
  type CompanionOverlayMetadata,
  type CompanionSecrets,
  type StackAddOptions,
  type StackAddResult,
  type StackCommandRunner,
  type StackListEntry,
  type StackRemoveOptions,
  type StackRemoveResult,
} from "./stack.ts";
export {
  remapOrganizationAndReencryptSecrets,
  type EncryptionKeyBundle,
  type RemapOrganizationOptions,
  type RemapOrganizationReport,
} from "./migrate-org.ts";
export {
  initUiPluginFolder,
  loadUiPluginFolder,
  pushUiPluginFolder,
  runUiPluginCli,
  startUiPluginDevServer,
  type InitUiPluginOptions,
  type LoadedUiPluginFolder,
  type LocalUiPluginDevHandle,
  type PushUiPluginOptions,
  type PushUiPluginResult,
} from "./ui-plugin.ts";
