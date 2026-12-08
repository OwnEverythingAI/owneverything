# 0063. Bridge-first Slack notifications, team approvals, and scale-to-zero control plane boundaries

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0023 (Capability ports and adapter plugins), ADR 0034 (Conversation memory and Slack capture), ADR 0054 (Unified notifications), ADR 0061 (v0.5 reset), ADR 0062 (Personal AI Connections and operational authority boundaries)

## Context

Small teams already collaborate in Slack and external calendars all day and rarely keep a separate operations tab open continuously. On `main` today, workspace notifications are in-app only (ADR 0054), Approvals Inbox resolution is restricted strictly to `owner` members (`liveOwner`), and Slack capture relies on passive `message.channels` subscriptions that would wake scale-to-zero single-tenant workspaces on every channel message. Meanwhile, single-tenant managed hosting and future customer-VPC Bring-Your-Own-Cloud (BYOC) deployments both depend on keeping core OwnEverything vendor-agnostic while delegating fleet routing, OAuth brokerage, and webhook fan-in to a thin external Control Plane.

## Options considered

1. **Replace Slack and Calendar on Day 1 with real-time built-in chat and passive firehose ingestion.** Maximizes self-containment, but creates a steep adoption cliff for existing teams and prevents scale-to-zero compute and databases from sleeping during normal team chatter.
2. **Bridge-first notifications, explicit-intent Slack, team-delegated approvals, and vendor-agnostic ports (chosen).** Coexists with Slack and external calendars immediately, preserves scale-to-zero sleep economics, unblocks non-owner team members on approvals, and keeps the identical core container portable across self-hosted, managed cloud, and customer-VPC BYOC topologies.

## Decision

Option 2. OwnEverything adopts four architectural boundaries:

1. **Unified outbound delivery ports (`notifications.delivery`, `email.outbound`):** Core defines vendor-agnostic ports for out-of-app alerts (Approvals Inbox requests, mentions, critical alerts) and transactional email (invitations, password recovery, digests). Managed deployments default to Slack + Resend adapters; self-hosted and BYOC deployments can swap in Slack incoming webhooks, AWS SES, Postmark, or SMTP without changing core modules.
2. **Bridge-first, zero-firehose Slack integration:**
   - Outbound approval and alert cards post to configured Slack channels or DMs via the workspace-scoped bot connection (`xoxb-`).
   - Real-time inbound Slack traffic is strictly **explicit-intent**: interactive `[Approve]` / `[Reject]` button actions (`block_actions`, verified against a linked workspace member's live permissions and `expectedVersion`), explicit `@OwnEverything` mentions (`app_mention`), and a *"Save to Business Memory"* message shortcut that fetches only the selected thread on demand.
   - Daily ambient Slack context is gathered via **on-demand pull** (optional `member`-scoped user token `xoxp-` for `search.messages`; `workspace`-scoped `xoxb-` for channel/thread reads) and optional low-frequency scheduled **heartbeat sweeps** into Business Memory — never passive `message.channels` firehose ingestion on scale-to-zero managed hosting.
   - Built-in Messaging and Calendar remain optional runtime `/catalog` modules rather than required Day-1 replacements; external calendars sync deterministically through `calendar.provider`.
3. **Team-scoped Approvals Inbox with edit-before-approve:** Relax the `owner`-only approval guard so `editor` members granted `approval:manage` can inspect, inline-edit payloads/drafts, and resolve Approvals Inbox items alongside `owner`s (in the web UI, via linked Slack actions, or via Personal AI Connections per ADR 0062).
4. **Thin external Control Plane & BYOC-ready vendor-agnostic core:**
   - Core OwnEverything remains strictly standard Node + Postgres 17 + capability ports (`connections.oauth-broker`, `email.outbound`, `notifications.delivery`, `payments.provider`, `scm.client`), adding only vendor-agnostic scale-to-zero hooks (`POST /api/internal/tick`, `DATABASE_DIRECT_URL` with pooler `prepare: false`), deterministic CSV/Markdown bulk import, and MCP-assisted migration workflows.
   - On managed cloud, a thin external Control Plane owns workspace provisioning, central heartbeat ticking, `<100ms` Slack webhook signature verification and async wake-forwarding to tenant runtimes, scoped LLM credit proxying (keeping platform API keys outside tenant runtimes), OAuth brokerage (preserving strict separation between deterministic human-driven Google Workspace sync clients and any future agentic-flagged Workspace MCP clients), and checkpointed release rollouts.
   - Because core carries zero host-vendor lock-in, future customer-VPC BYOC deployments run the exact same container image against customer-managed Postgres, IAM-authenticated Vertex AI / AWS Bedrock, and AWS SES.

## Consequences

- Teams can adopt OwnEverything alongside Slack and Google Calendar immediately and resolve approvals where they already work without keeping workspaces awake on idle chat.
- Scale-to-zero single-tenant workspaces stay asleep during idle periods, keeping managed infrastructure predictable and preserving clean portability to self-hosting and BYOC.
- Managed cloud launches require submitting OwnEverything's Slack App to the official Slack Marketplace (to avoid unlisted-app history/replies rate throttling) and maintaining a dedicated Google Cloud project for OwnEverything's OAuth consent screen and restricted-scope compliance.
