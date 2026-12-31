/**
 * @owneverything/core
 *
 * The substrate: identity, organizations, permissions, audit, the event bus,
 * and the plugin registry. Core depends only on @owneverything/contracts (ADR 0002).
 */
import postgres from 'postgres';
export type { EventBus, EventHandler, PublishOptions, Subscription } from './events/bus.ts';
export { InMemoryEventBus } from './events/in-memory.ts';
export {
  PostgresOutboxEventBus,
  type OutboxMode,
  type OutboxOptions,
} from './events/postgres-outbox.ts';
export { PluginRegistry } from './plugins/registry.ts';
export { PortRegistry } from './plugins/ports.ts';
export {
  AgentPromptRegistry,
  agentPrompt,
  agentPromptsFor,
  type AgentPrompt,
  type RegisteredAgentPrompt,
} from './plugins/prompts.ts';
export {
  ScheduledJobRegistry,
  runScheduledJobs,
  type ScheduledJob,
  type ScheduledJobDefinition,
  type ScheduledJobWakeContext,
} from './plugins/schedules.ts';
export {
  isValidIanaTimeZone,
  nextCronRunAt,
  parseCronExpression,
  type CronField,
  type ParsedCronExpression,
} from './plugins/cron.ts';
export {
  WorkerLoopRegistry,
  inspectWorkerLoops,
  runWorkerLoopsOnce,
  type RegisteredWorkerLoop,
  type WorkerLoopContext,
  type WorkerLoopDefinition,
  type WorkerLoopReadiness,
  type WorkerLoopRunResult,
  type WorkerLoopStatus,
  type WorkerLoopWakeContext,
} from './plugins/workers.ts';
export {
  createDb,
  migrateCore,
  resolveMigrationsFolder,
  withMigrationAdvisoryLock,
  withMigrationsDir,
  type CreateDbOptions,
  type Db,
  type DbExecutor,
} from './db/index.ts';
export { coreSchema } from './db/schema.ts';
export {
  ActionRegistry,
  AttributeRegistry,
  ActionError,
  touchRecord,
  agentCallableActions,
  agentCallablePermissions,
  resolveAutonomyDecision,
  agentCallableActionsForPrincipal,
  personalAiCallableActions,
  personalAiCallableActionsForPrincipal,
  type ActionContext,
  type PrepareOutsideTxContext,
  type AgentDetail,
  type AgentPresentation,
  type Principal,
  type ActionOverride,
} from './actions/registry.ts';
export {
  APPROVAL_POLICY_KEY,
  ActionRuntime,
  EXTERNAL_TOOL_INVOKE_ACTION,
  resolveExternalToolAutonomyDecision,
  type ActionRuntimeOptions,
  type CommittedMutationEvent,
} from './actions/runtime.ts';

export interface PostgresListenHandle {
  unlisten(): Promise<void>;
}

export interface PostgresListenClient {
  listen(
    channel: string,
    onNotify: (payload: string) => void,
    onListen?: () => void,
  ): Promise<PostgresListenHandle>;
  end(options?: { timeout?: number }): Promise<void>;
}

/** Creates a single-connection Postgres client dedicated to `LISTEN`/`UNLISTEN`. */
export function createPostgresListenClient(
  connectionString: string,
): PostgresListenClient {
  const client = postgres(connectionString, { max: 1 });
  return {
    listen: (channel, onNotify, onListen) =>
      client.listen(channel, onNotify, onListen),
    end: (options) => client.end(options),
  };
}
export { companies, contacts, actionReceipts, actionFailures } from './db/records.ts';
export { migratePlugin } from './db/index.ts';
export {
  isWorkspaceMember,
  requireWorkspaceMember,
  workspaceMemberNames,
  workspaceRole,
  workspaceMembersWithRole,
  type WorkspaceMemberName,
  type WorkspaceRole,
} from './workspace/members.ts';
export type { ServerPlugin } from './plugins/server.ts';

export { coreMigrationsFolder } from "./db/index.ts";
export {
  migrationPlan,
  readAppliedMigrations,
  type MigrationEntry,
} from "./db/migration-plan.ts";
export {
  ConfigurationRegistry,
  configurationInstanceKey,
  type ConfigurationDefinition,
} from "./configuration/registry.ts";
export {
  currentConfiguration,
  configurationHistory,
  configurationRevision,
  publishConfiguration,
  migrateConfiguration,
} from "./configuration/store.ts";

export { managedAgents, managedAgentGrants, agentCredentials, runCredentials } from "./workspace/agent-schema.ts";
export {
  authenticateRunCredential,
  issueRunCredential,
  revokeRunCredential,
  type AuthenticatedRunCredential,
  type IssueRunCredential,
} from "./workspace/run-credentials.ts";
export {
  authenticateAgentCredential,
  agentCredentialHash,
  type AuthenticatedAgentCredential,
} from "./workspace/credentials.ts";
export {
  mcpOauthClients,
  mcpOauthCodes,
  personalMcpTokens,
} from "./workspace/personal-token-schema.ts";
export {
  PERSONAL_TOKEN_SELF,
  personalTokenHash,
  authenticatePersonalToken,
  issuePersonalTokenForOAuth,
  registerMcpOAuthClient,
  getMcpOAuthClient,
  createMcpOAuthCode,
  consumeMcpOAuthCode,
  type AuthenticatedPersonalToken,
} from "./workspace/personal-tokens.ts";
export {
  setManagedAgentAccess,
  requireManagedAgent,
  requireManagedAgentGrant,
  requireAgentBriefAccess,
  agentMayBeNamedOnBriefs,
  isManagedAgent,
} from "./workspace/agents.ts";
export {
  createNotifications,
  resolveNotifications,
  NOTIFICATION_CREATE,
  NOTIFICATION_READ,
} from "./workspace/notifications.ts";
export { workspaceNotifications, notificationPreferences } from "./workspace/notification-schema.ts";
export {
  ACTIVITY_READ,
  AUDIT_CONFIGURATION_KEY,
  AUDIT_READ,
  AUDIT_RETAIN,
} from "./workspace/audit.ts";
export { retryKeyHash } from "./actions/runtime.ts";
export { workspaceApps } from "./workspace/app-schema.ts";
export {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceGrantState,
} from "./workspace/approval-schema.ts";
export { workspaceConnections } from "./workspace/connection-schema.ts";
export { workspaceExternalLinks } from "./workspace/external-links-schema.ts";
export {
  upsertWorkspaceExternalLinkInTx,
  type UpsertWorkspaceExternalLinkTxInput,
} from "./workspace/external-links.ts";
export {
  APPROVAL_READ,
  APPROVAL_MANAGE,
  APPROVAL_CHECKPOINT,
  RUNNER_STEP_CHECKPOINT_ACTION,
  lockRuntimeStateShare,
} from "./workspace/approvals.ts";
export {
  clearApprovalPolicyCacheForTests,
  evaluateApprovalPolicy,
  loadApprovalPolicyStrict,
  migrateApprovalPolicyV1ToV2,
  type PolicyEvalInput,
} from "./workspace/approval-policy.ts";
export {
  linkedExternalAccounts,
  resolveLinkedMember,
  type ExternalChatIdentity,
  type LinkedExternalAccount,
  type LinkedMemberResolution,
} from "./workspace/linked-members.ts";
export {
  APPROVAL_CHANNEL_METADATA_KEY,
  MAX_RATE_LIMITED_ATTEMPTS,
  NOTIFICATION_DELIVER,
  NOTIFICATION_DELIVERY_SERVICE,
  resolveDeliveryCredentials,
  runNotificationDeliveryOnce,
} from "./workspace/notification-deliveries.ts";
export { workspaceNotificationDeliveries } from "./workspace/notification-delivery-schema.ts";
export {
  CONNECTION_READ,
  CONNECTION_MANAGE,
  resolveConnectionEncryptionKey,
  readConnectionSecrets,
  refreshConnectionToken,
} from "./workspace/connections.ts";
export {
  createDirectOAuthBroker,
  createNangoOAuthBroker,
  nangoOAuthBrokerPlugin,
  type DirectOAuthProviderConfig,
  type NangoOAuthBrokerConfig,
  type OAuthBrokerFetchOptions,
} from "./workspace/oauth-brokers.ts";
export {
  APP_MANAGE,
  acquireWorkspaceAppsLimitLockInTx,
  enforceWorkspaceAppsLimitInTx,
  isAppEnabled,
  listEnabledAppIds,
  openAppSecrets,
  readAppSecrets,
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
} from "./workspace/apps.ts";
export {
  CUSTOM_MODULE_READ,
  CUSTOM_MODULE_WRITE,
  createCustomModulePrompt,
  listEnabledCustomModules,
} from "./workspace/custom-modules.ts";
export {
  workspaceCustomModules,
  workspaceCustomRecords,
} from "./workspace/custom-module-schema.ts";
export {
  listEnabledUiPlugins,
  loadUiPluginRevisionForHost,
  validateUiPluginCapabilitiesAgainstRegistry,
  type LoadedUiPluginFrameTarget,
} from "./workspace/ui-plugins.ts";
export {
  workspaceUiPlugins,
  workspaceUiPluginRevisions,
  workspaceUiPluginRevisionEvents,
} from "./workspace/ui-plugin-schema.ts";
export { intersectAllowedActions } from "./actions/registry.ts";
export {
  fetchValidatedTarget,
  safeOutboundFetch,
  validateOutboundTarget,
  validateOutboundUrl,
  validateOutboundUrlSyntax,
  scrubSecrets,
  type OutboundUrlOptions,
  type ValidatedOutboundTarget,
} from "./security/outbound.ts";
export {
  DEFAULT_SIGNATURE_SKEW_SECONDS,
  signContextTimestampedHmac,
  signTimestampedHmac,
  verifyContextTimestampedHmac,
  verifyTimestampedHmac,
  type TimestampedHmacScheme,
  type VerifyContextTimestampedHmac,
  type VerifyTimestampedHmac,
} from "./security/signatures.ts";
export {
  STANDARD_WEBHOOK_TOLERANCE_SECONDS,
  signStandardWebhook,
  verifyStandardWebhook,
  type VerifyStandardWebhook,
} from "./security/standard-webhooks.ts";
export {
  parseEncryptionKey,
  resolveWorkspaceEncryptionKey,
  sealSecret,
  openSecret,
  sealSecretRecord,
  openSecretRecord,
} from "./security/credentials.ts";
export {
  parseSendBarrierEnv,
  isSendBarrierBlocked,
  assertSendBarrierCleared,
  markSendBarrierClearedInMemory,
  resetSendBarrierCacheForTests,
  type ParsedSendBarrier,
} from "./security/send-barrier.ts";
export {
  isValidSuppressionDomain,
  isValidSuppressionEmail,
  normalizeSuppressionTarget,
  parseUnsubscribeSecrets,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  UnsubscribeTokenClaims,
  type ParsedUnsubscribeSecretRing,
  type SignUnsubscribeTokenInput,
  type VerifyUnsubscribeTokenResult,
} from "./security/unsubscribe-token.ts";
export {
  contactSuppressions,
  sendBarrierResolutions,
  workspaceReplayedSuppressions,
} from "./workspace/suppression-schema.ts";
export {
  SUPPRESSION_RECONCILE,
  isRecipientSuppressedByReplay,
} from "./workspace/suppressions.ts";
export {
  emailBarrierClears,
  emailDispatches,
  emailSenders,
} from "./workspace/email-dispatch-schema.ts";
export { workspaceEmailConnections } from "./workspace/email-connection-schema.ts";
export {
  EMAIL_CONNECTION_LIMIT,
  describeEmailConnection,
  isConnectionInbox,
  lockEmailConnectionForSend,
  emailConnectionWebhookPath,
  emailConnectionWebhookUrl,
  markEmailConnectionWebhookVerified,
  readEmailConnectionApiKey,
  readEmailConnectionWebhookSecret,
  registerEmailConnectionActions,
  type EmailConnectionSummary,
} from "./email/connections.ts";
export {
  acquireEmailBatchLocks,
  acquireEmailOrgDomainRegistrationLock,
  acquireEmailRecipientLock,
  acquireEmailSenderLock,
  extractNormalizedEmailAddress,
  normalizeEmailOrDomain,
  normalizeSenderKey,
} from "./email/locks.ts";
export {
  DEFAULT_DKIM_SELECTORS,
  clearRecipientMxCache,
  verifyRecipientMx,
  verifySenderDnsPreflight,
  withDnsResolver,
  type DnsResolver,
  type MxCacheEntry,
} from "./email/dns-preflight.ts";
export {
  EMAIL_MANAGE as EMAIL_BARRIER_MANAGE,
  activeSendBarrierToken,
  isSendBarrierActive,
  registerBarrierActions,
  resetBareSendBarrierStateForTest,
} from "./email/barrier.ts";
export {
  EMAIL_MANAGE,
  EMAIL_READ,
  findActiveSuppression,
  registerSuppressionActions,
  suppressContactInTx,
  type SuppressContactTxInput,
} from "./email/suppressions.ts";
export {
  MAX_SUPPRESSION_MIRROR_ATTEMPTS,
  SUPPRESSION_MIRROR_PERMISSION,
  SUPPRESSION_MIRROR_SERVICE,
  registerSuppressionMirrorActions,
  runSuppressionMirrorOnce,
  suppressionMirrorPrincipal,
} from "./workspace/suppression-mirror-worker.ts";
export {
  BULK_PROVIDERS,
  domainsShareOrganizationalDomain,
  extractOrganizationalDomain,
  findDedicatedSecondaryDomainConflict,
  isApexOrRootDomain,
  isRootDomainAllowedForLane,
  registerSenderActions,
  viewEmailDispatch,
  viewEmailSender,
} from "./email/senders.ts";
export {
  DISPATCH_LEASE_MS,
  PreClaimDispatchError,
  dispatchBulkEmail,
  dispatchEmailWithTransport,
  dispatchOutboundEmail,
  earliestPendingInFlightClaim,
  getEmailBulkProvider,
  getEmailOutboundProvider,
  hasEmailBulkPort,
  hasEmailOutboundPort,
  hasTrackingPixelOrClickWrapper,
  hasValidRfc8058Headers,
  reconcileExpiredEmailDispatches,
  recordEmailDeliveryFeedback,
  subscribeEmailDispatchClaims,
  tripEmailSenderCircuitBreakerInTx,
  type DispatchBulkEmailInput,
  type DispatchBulkEmailResult,
  type DispatchCommonOptions,
  type DispatchEmailWithTransportInput,
  type DispatchOutboundEmailInput,
  type DispatchOutcome,
  type DispatchTransportResult,
} from "./email/chokepoint.ts";
export {
  S3StorageError,
  createLocalObjectStorageAdapter,
  createS3ObjectStorageAdapter,
  isLocalObjectStorageAdapter,
  localObjectStorageManifest,
  localObjectStoragePlugin,
  resolveLocalObjectStorageConfig,
  resolveS3ObjectStorageConfig,
  s3ObjectStorageManifest,
  s3ObjectStoragePlugin,
  validateStorageKey,
  type LocalObjectStorageAdapter,
  type LocalObjectStorageConfig,
  type S3ObjectStorageConfig,
  type S3ResolvedCredentials,
} from "./storage/index.ts";
