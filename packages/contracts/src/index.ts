/**
 * @owneverything/contracts
 *
 * Schemas shared by core, modules, and plugins. This package depends on
 * nothing else in the repository (ADR 0002). Everything here is part of the
 * versioned plugin API (ADR 0003); changes are platform-level decisions.
 */
export * from "./entities.ts";
export * from "./events.ts";
export * from "./plugin.ts";
export * from "./records.ts";
export * from "./ports.ts";
export * from "./storage.ts";
export * from "./crm.ts";
export * from "./crm-workspace.ts";
export * from "./projects.ts";
export * from "./task-query.ts";
export * from "./workspace-search.ts";
export * from "./email.ts";
export {
  EmailDispatchCheckInput,
  EmailDispatchPort,
  EmailDispatchStatus,
  EmailDispatchTransactionalInput,
  TransactionalHeaders,
  type CoreEmailDispatch,
} from "./email-dispatch.ts";
export * from "./capture.ts";
export * from "./support.ts";
export * from "./team.ts";
export * from "./documents.ts";
export * from "./messaging.ts";
export * from "./workspace.ts";

export * from "./configuration.ts";
export * from "./agent-providers.ts";

export * from "./agent-management.ts";
export * from "./agent-runner.ts";

export * from "./memory.ts";

export * from "./inbox.ts";
export * from "./agent-credentials.ts";
export * from "./personal-tokens.ts";
export * from "./agent-identities.ts";
export * from "./ops.ts";
export * from "./automations.ts";
export * from "./remote-plugins.ts";
export * from "./external-links.ts";
export * from "./github.ts";
export * from "./calendar.ts";
export * from "./notifications.ts";
export * from "./notification-delivery.ts";
export * from "./stats.ts";
export * from "./reports.ts";
export * from "./audit.ts";
export * from "./apps.ts";
export * from "./billing.ts";
export * from "./broadcasts.ts";
export * from "./studio.ts";
export * from "./custom-modules.ts";
export * from "./ui-plugins.ts";
export * from "./approvals.ts";
export * from "./connections.ts";
export * from "./email-connections.ts";
export * from "./scm.ts";
export * from "./payments.ts";
export {
  BufferedSuppressionItem,
  ReconcileSuppressionsInput,
  ReconcileSuppressionsResult,
  SuppressionMirrorHttpBody,
  SuppressionMirrorHttpResult,
  SuppressionMirrorPort,
  SuppressionReconcileHttpBody,
  SuppressionReplayPort,
  type SuppressionMirrorAdapter,
  type SuppressionReplayAdapter,
} from "./suppressions.ts";
export * from "./outbound.ts";
export * from "./catalog/index.ts";
