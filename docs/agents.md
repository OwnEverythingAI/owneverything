# Agents

The Agents module provides the unified **v0.5 Agent OS**: encrypted provider connections (`agents_connections`), workspace and per-agent monthly spend budgets and rate limits (`agents_budgets`, `agents_profiles`), pluggable `AgentRunner` adapters (`builtin`, `webhook`, `cli`), data-driven **Role Templates**, event/heartbeat/`@mention` triggers, risk-tier autonomy policies (`read`, `internal_write`, `external_effect`, `admin`) integrated with the **Approvals Inbox**, attempt reconciliation (`agents_attempts`), worker health (`agents_worker_health`), and registered agent identities (`workspace.agent.*` / `workspace.agentCredential.*`).

## Runners, Role Templates, Triggers & Autonomy Policies

- **Three `AgentRunner` adapters:**
  - `builtin`: Multi-turn tool-calling Workspace Runner supporting Anthropic, OpenAI, Google Gemini, OpenAI-compatible endpoints, and keyless local Ollama over enabled workspace actions, Hermes Memory, and SSRF-protected `web_fetch`.
  - `webhook`: Signs HMAC-SHA256 wakeups (`X-OwnEverything-Signature: sha256=...`) with a short-lived `oe_run_` credential and `POST /api/mcp` URL; completions report via `agents.run.complete`.
  - `cli`: Spawns official, unmodified `claude`, `codex`, or `openclaw` subprocesses with a `0o600` scoped MCP config (and inline `-c mcp_servers.owneverything.*` env-token config for `codex`, plus `-p ... --output-format json` when `OWNEVERYTHING_CLI_COMMAND_OPENCLAW=agy`), scrubbed environment (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` omitted), and short-lived `oe_run_` token.
- **Bring Your Own Subscription (Self-Hosted & Cloud Compliance):**
  - On self-hosted Docker or Fly.io deployments, mount persistent `$HOME` storage and run `codex login --device-auth`, `claude setup-token`, or official `agy` login once (setting `OWNEVERYTHING_CLI_COMMAND_OPENCLAW=agy` for Antigravity headless loops, or registering OwnEverything via `agy mcp add`). Because the `cli` runner preserves `HOME` and omits raw API keys, scheduled **heartbeats** (recommended every 4–8 hours with bounded `maxActionsPerRun`) draw from your existing flat-rate subscription without per-token API markups.
  - On multi-tenant Managed Cloud deployments, keep consumer OAuth credentials strictly on the customer's own desktop or self-hosted container connecting over **HTTP MCP** (`POST /api/mcp`), never proxied on shared SaaS servers.
  - See [managed-hosting-and-byos.md](managed-hosting-and-byos.md) for the single-tenant managed hosting exploration (Fly.io Sprites + isolated Neon Postgres), customer-owned remote worker model, and provider Terms of Service compliance guardrails.
- **Starter Role Templates:** Owners can instantiate **Onboarding Coordinator**, **Support Triager**, **Engineering PM**, or **Sales/CRM Assistant** in **Agents → Registered agents → Role templates** (`agents.template.list` / `agents.template.instantiate`), or configure custom profiles via `agents.profile.save`.
- **Triggers & Rate Limits:** Profiles subscribe to wildcard/glob `EventBus` patterns (e.g. `support.*`, `crm.deal.won`, gated by `workspace_apps`), scheduled heartbeats, `@mention` messages, or manual triggers (`agents.run.trigger`), bounded by `monthlyMicroUsdCap` (auto-pausing `builtin` at 100%), `maxConcurrentRuns`, `maxRunsPerHour`, `maxActionsPerRun`, and `maxActionsPerHour`.
- **Risk Tiers & Approvals Inbox:** Every action carries a `riskTier` (`read`, `internal_write`, `external_effect`, `admin`) mapped per agent to `auto`, `approve`, or `deny`. Actions marked `approve` pause non-blockingly in `/approvals` (`workspace_approvals`) and return `{ status: "pending_approval", approvalId }` so the run finishes cleanly. Owners, and editors granted approval access, resolve them in the web app, through a Personal AI Connection or from a Slack card ([approvals](approvals.md)).

## Provider connections and budgets

For browser-managed connections, provider selection, usage budgets and worker operations, follow the [agent management guide](agent-management.md). Provider keys are encrypted in Postgres using `OWNEVERYTHING_AGENT_ENCRYPTION_KEY`.

Apply migrations before starting the new build. The web server runs the
unified worker embedded by default (`OWNEVERYTHING_EMBEDDED_WORKER=1`); to run
it separately, set `OWNEVERYTHING_EMBEDDED_WORKER=0` and run `pnpm worker`:

```sh
pnpm auth migrate
pnpm build
OWNEVERYTHING_EMBEDDED_WORKER=0 pnpm start
# In a separate process with the same environment and database:
pnpm worker
```

## Registered agents

An agent that runs outside the workspace, such as a hosted assistant, is registered with **Register agent** in the **Registered agents** view of Agents, or with `workspace.agent.register` ([ADR 0058](adr/0058-registered-agent-identities.md)):

```json
{ "action": "workspace.agent.register",
  "idempotencyKey": "<uuid>",
  "input": { "agentId": "agent:support-assistant",
             "name": "Support assistant",
             "description": "Reads escalation briefs and proposes fixes.",
             "responsibleUserId": "<owner or editor user ID>" } }
```

The ID is `agent:` followed by lowercase letters, digits and dashes, and never changes. The identity starts enabled with no grants and no credential. Owners then set its grants with `workspace.agent.setGrants` at the expected version:

```json
{ "agentId": "agent:support-assistant", "expectedVersion": 1,
  "grants": { "projects": [{ "id": "<project ID>", "access": "propose" }],
              "channels": ["<channel ID>"],
              "documentSpaces": ["<space ID>"],
              "briefs": true } }
```

- A channel or document space listed by ID alone is read-only. List it as `{ "id": "<ID>", "access": "write" }` to let the agent also post replies or write pages there.
- `briefs` lets Memory publish briefs naming the agent and lets the agent read them. Without it, publishing a brief that names the agent is refused.
- You must be able to read each resource you add. Direct conversations cannot be granted, and there are no wildcard or administration grants.

Every call rechecks the grant, the enabled flag and the responsible member, who must still be an owner or editor and must themselves have access to any private resource. If the responsible member leaves or becomes a viewer, the agent and its credential stop working until an owner calls `workspace.agent.reassign` with a new owner or editor; the receipt records who made the change and the previous responsible member. Disable and enable with `workspace.agent.disable` and `.enable`. Each change publishes `workspace.agent.changed` with the agent ID and version only.

Open the agent from the list. Its page has three tabs, and the link in the address bar names the open one, so a reload or a shared link returns to it:

- **Settings**: name, description, responsible member, autonomy policy, and the runner, triggers and limits. The monthly cap is entered in US dollars.
- **Access**: grants and the credential. Only granted resources are listed; add one with **Add a project…**, **Add a channel…** or **Add a document space…**, choose its access, and save. Choosing **No access** removes the grant when you save.
- **Runs**: queue a run by hand and see the agent's recent runs.

A paused agent shows **Paused** in the list and on its page, with a **Resume agent** button at the top of the page. The built-in runner pauses an agent when it reaches its monthly cap.

Issue the credential from the **Credential** section of the Access tab, or with `workspace.agentCredential.issue` as below. The page shows the secret once and never again; dismissing it or reloading removes it. The ticked permissions are the ones the credential holds; to change them, tick the new set and rotate, then give the agent the new secret. A disabled agent's credential cannot be issued or rotated, but it can still be revoked. The page also shows the credential's last use. Per-call history is in the web process's MCP audit log; there is no browser activity list.

## Remote agent credentials

An owner with `agent:manage` can issue one credential per enabled managed identity with `workspace.agentCredential.issue`, naming the agent ID, an explicit permission list and an optional expiry. The `oe_agent_...` secret is shown once and stored only as a hash; retry receipts and events never contain it. Each permission must be one the owner holds and must guard a read action or an agent-invocable mutation. Rotate with `workspace.agentCredential.rotate` (the next version replaces the old one at once) and revoke with `workspace.agentCredential.revoke`. The list action shows status and last use without secrets.

A credential stops working as soon as the identity is disabled, its responsible member leaves the workspace (or, for a registered agent, becomes a viewer), it expires or it is revoked. It is not a membership: the identity's resource grants still decide which projects, pages and channels it reaches. Configure the client as described in [MCP: HTTP transport](mcp.md#http-transport), and rotate every credential after restoring a backup.
