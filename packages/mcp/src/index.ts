/**
 * @owneverything/mcp
 *
 * A Model Context Protocol server over the action runtime. It serves read
 * actions and mutations marked `agentInvocable` over stdio for an
 * operator-started agent (ADR 0016) and over HTTP for agents holding an
 * owner-issued credential (ADR 0039). It depends only on core and contracts,
 * never on a module or the host, and it is server code: do not import it from
 * browser bundles.
 */
export {
  agentPermissions,
  agentPrincipal,
  permissionSets,
  readAgentConfig,
  StartupError,
  type AgentConfig,
} from "./principal.ts";
export {
  HYBRID_DIRECT_ACTIONS,
  HYBRID_META_TOOL_NAMES,
  HYBRID_TOOL_THRESHOLD,
  resolveHybridMode,
  type HybridCallVia,
  type ToolDisclosureMode,
} from "./hybrid.ts";
export {
  ACTIONS_RESOURCE_URI,
  agentActions,
  agentReceiptKey,
  agentTools,
  createAgentMcpServer,
  createMcpServer,
  createReadOnlyMcpServer,
  DETAIL_ARGUMENT,
  invalidInputMessage,
  leanSchema,
  MutationArguments,
  personalAiToolsForPrincipal,
  personalReceiptKey,
  PROMPT_REQUEST,
  readOnlyActions,
  readOnlyTools,
  SERVER_NAME,
  SERVER_VERSION,
  serverInstructions,
  toMcpToolName,
  type ReadOnlyPlatform,
  type ServerInstructionsOptions,
  type ServerOptions,
} from "./server.ts";
export {
  isAllowedRedirectUri,
  isApprovedRedirectUri,
  mcpOAuthAuthorizationServerHandlers,
  mcpOAuthAuthorizeHandlers,
  mcpOAuthProtectedResourceHandlers,
  mcpOAuthRegisterHandlers,
  mcpOAuthTokenHandlers,
  type McpOAuthOptions,
  type McpOAuthStoreOverrides,
} from "./oauth.ts";
export {
  exportPublicJwks,
  handleOidcDiscovery,
  handleOidcJwks,
  handleOidcUserinfo,
  lookupOidcUser,
  oidcDiscoveryHandlers,
  oidcJwksHandlers,
  oidcUserinfoHandlers,
  signOidcIdToken,
  verifyOidcIdToken,
  type OidcIdTokenClaims,
  type OidcJwks,
  type OidcPublicJwk,
  type OidcSigningAlg,
  type OidcUserProfile,
  type OidcUserinfoOptions,
  type SignOidcIdTokenInput,
  type VerifyOidcIdTokenExpected,
} from "./oidc.ts";
export {
  handleMcpHttpRequest,
  MCP_HTTP_MAX_BODY_BYTES,
  mcpHttpHandlers,
  type HttpServerOptions,
  type McpWorkspace,
} from "./http.ts";
export { startStdioServer } from "./stdio.ts";
export { runMcpCli, type ClosablePlatform } from "./cli.ts";
