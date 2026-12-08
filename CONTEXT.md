# OwnEverything

An open-source, self-hostable business system of record and human control plane shared by a team and its AI.

## Language

**Workspace**:
A single organization's owned system of record, containing its enabled applications, business records, shared memory, approvals, and audit trail.
_Avoid_: Tenant, account, org, instance

**Workspace Pulse**:
The deterministic home overview showing what needs human attention right now across enabled applications.
_Avoid_: Dashboard, daily digest, AI briefing

**Business Memory**:
The shared, structured repository of company facts, decisions, playbooks, and learnings accessible to both team members and authorized AI.
_Avoid_: Wiki, prompt file, knowledge base

**Approvals Inbox**:
The human review queue where proposed external actions pause until a person inspects, optionally edits, and approves or rejects them.
_Avoid_: Notification center, task inbox, confirmation modal

**Autonomous Agent**:
A delegated operational worker configured in the workspace to carry out asynchronous multi-step business work under explicit budgets, permissions, and approval rules.
_Avoid_: Chatbot, copilot, personal AI, script

**Personal AI Connection**:
A workspace member's own AI client connected under their live permissions, able to carry out day-to-day operations and resolve approvals on their behalf without holding workspace security-administration authority.
_Avoid_: Autonomous agent, bot account, shared API key

**Starter Pack**:
A declarative configuration bundle of enabled applications, workflow defaults, Business Memory playbooks, and Autonomous Agent role templates that adapts a workspace without forking core code.
_Avoid_: Vertical fork, custom build, industry edition
