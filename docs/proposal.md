# Project proposal: OwnEverything

**Working concept:** OwnEverything is an open-source platform for running business software you can own, customize, and extend.

OwnEverything is self-contained and has no external product dependencies.

**Positioning:** Your business software. Your code. Your data. Your AI team.

## Executive summary

OwnEverything will offer a collection of connected business applications built on a shared foundation. A company can choose the tools it needs, run them itself or choose a future managed service, and customize and maintain the software with its own team or chosen tools.

The longer-term vision is a credible alternative to assembling a business from dozens of disconnected SaaS products. Instead of renting fixed workflows from each vendor, a company can own a software environment that evolves with it.

The initial audience is technical founders and lean engineering teams who value ownership, are comfortable with open source, and want software adapted to their business without hiring a dedicated team for every internal tool.

The central hypothesis is that owning connected business applications makes useful customization practical: people can inspect, test, and maintain changes to software they already use.

Each installation has a portable source workspace. OwnEverything manages it by
default; customers can inspect or export it, and optionally connect their own
repository. Ownership does not require operating Git or having a GitHub account.
This managed experience is planned; current packaging and maintenance commands
are operator-driven.

**Proposed first release:** A small, self-hostable business workspace with two connected capabilities, a useful cross-application workflow, and a demonstration of safely making and maintaining a customer-specific change.

This proposal describes a direction to validate, not a commitment to build an entire suite before finding customers.

## 1. The problem

Businesses rely on a growing collection of software for customer management, documentation, projects, communication, operations, and monitoring. Each tool has its own data model, permissions, workflows, integrations, and pricing.

That creates several problems:

- **Fragmented context.** Data about the same customer, project, or incident lives in multiple systems. People and agents have to reconstruct context across tools.
- **Software that cannot adapt enough.** Teams often reshape their processes around the limits of a SaaS product, or build and maintain fragile integrations.
- **Accumulating vendor costs.** Companies may pay for broad products while using only a subset of their capabilities.
- **Limited ownership.** Even when customers can export their data, they typically cannot take the application, its behavior, and its customizations with them.
- **A maintenance burden.** Self-hosting or building internal software offers more control, but creates an ongoing need for security updates, operational support, and development capacity.

AI coding tools reduce the cost of building software, but the work does not end when an application is created. It must keep running, remain secure, adapt to changing needs, and coexist with the rest of the business.

## 2. The proposed solution

OwnEverything combines three things:

1. **An open-source foundation and application library.** Customers can inspect, run, and modify the software.
2. **A shared business substrate.** Applications share core concepts, identity, permissions, and a way to exchange events and invoke actions.
3. **Agent-assisted development.** Customers can use their chosen agents to help install, customize, test, update, and improve the software, subject to their chosen level of oversight.

A user could start with a CRM and a project workspace, for example, then ask:

> "When a deal is marked won, create an onboarding project, assign an owner, and prepare a customer handoff document."

The customer can inspect the resulting workflow and code. Their chosen team can then maintain that workflow as the underlying software changes.

Over time, the same agent teams could work on the customer's own business-facing application and backlog.

## 3. Who it serves first

### Initial customer

A technical founder or small engineering team at a growing business that:

- Uses several disconnected business tools.
- Has at least one workflow they want to customize across those tools.
- Can evaluate and deploy open-source software, or wants a managed option.
- Has too little engineering capacity to maintain a collection of internal tools.
- Is willing to experiment with AI agents under human oversight.

### Future customers

- Growing companies that want a connected, customized operating environment without managing every component themselves.
- Larger organizations that want selected applications deployed in their own cloud and maintained under their security and access controls.
- Developers and open-source contributors who want to extend the platform or build applications on it.

The enterprise opportunity remains part of the architecture, but enterprise sales and cloud deployment templates should not dictate the first release.

## 4. Product vision

A customer chooses applications from a catalog, deploys them into an environment they control, and uses them through a connected workspace. The applications share enough foundation to make cross-product workflows natural.

The catalog could eventually include:

- CRM and customer records.
- Documentation and knowledge management.
- Projects and internal workflows.
- Communication and collaboration.
- Error tracking and observability.
- Other business-specific applications.

These are future categories, not initial commitments. An error tracker, for example, would need specialized ingestion, storage, and reliability capabilities. The architecture should allow such a module eventually without pretending the first release provides them.

### The user experience

1. **Choose:** Select the applications and workflows the business needs.
2. **Deploy:** Run locally, choose a future managed hosting option, or deploy into a supported customer cloud.
3. **Use:** Work in applications that share identity and relevant business context.
4. **Customize:** Describe a desired change; the customer’s chosen team or agent proposes and implements it.
5. **Review:** Review a readable change summary, test results, and preview before publication. Source and version-control details are available on demand; GitHub and pull requests are optional.
6. **Maintain:** Receive updates, security fixes, and ongoing improvements.
7. **Leave:** Export the customer's data, code, configuration, and documented deployment setup so the software can continue independently.

The final step is essential to the ownership promise. Portability should be tested, not treated as a marketing claim.

### Potential future direction: business-owned expertise

**Exploratory, outside the first release.** Businesses could own the expertise
their agents accumulate alongside their software and data. The hypothesis is
that connected operational data, reviewed decisions, and observed outcomes can
help agents perform a business's particular processes better. Data ownership
alone does not establish that advantage; measurable improvements in execution do.

Keep three responsibilities distinct:

- **Current knowledge:** Retrieve live business records and documents through
  permission-controlled tools, rather than relying on training to remember
  changing facts.
- **Required behavior:** Keep permissions, approvals, and mandatory business
  rules in explicit workflows and plugins. A trained model does not replace
  those controls.
- **Learned behavior:** Explore fine-tuning the models used by agents to improve
  classification, drafting, investigation, and tool selection using reviewed
  examples of the business's work.

Support is one possible experiment: capture the authorized context and actions
used to resolve a ticket, human corrections to proposed responses or routing,
and evidence of the outcome. A closed ticket alone is not proof of a good
resolution. Curated examples could teach a specialist how the business handles
support; they should not turn every conversation or activity log into training
data automatically.

Start with one recurring workflow and a capable general model. If a customer
chooses to explore training, collect suitable examples under explicit access,
retention, and training-use policies, and build representative evaluation cases
kept separate from training examples. Compare a specialized model against the
general-model baseline on quality, human correction effort, latency, and total
cost, including training and serving. Adopt fine-tuning only when the results
justify it; improved context, tools, or workflows may be sufficient.

[Fireworks](https://fireworks.ai/product/training) is a candidate training and
inference provider to investigate, not a selected dependency or an implemented
integration. Provider choice, model licenses, data handling, deployment options,
and economics remain open. Training should fit behind documented extension
points and preserve the ability to change providers.

If pursued, the ownership and exit design should include customer-specific
workflow code, curated training datasets, evaluation cases, training configuration,
and resulting adapters or model weights, subject to underlying licenses and data
rights. Verify that exported assets can be used independently, and evaluate
provider retention, tenant isolation, and who may access trained models. Any
cross-customer use of examples or trained assets would require separate explicit
authorization. Neither training infrastructure nor automatic learning is part of
the current implementation sequence.

## 5. Product principles

1. **Ownable by default.** A customer can run the open-source software and retain their data and customer-specific code. Source management is handled for them by default, with inspection and export available on demand.
2. **Opinionated core, replaceable edges.** Provide a simple default stack while allowing specialized modules to use different technologies when justified.
3. **Applications share meaning, not necessarily one database.** Common entities and contracts create a connected experience; individual modules retain their own domain models and storage when needed.
4. **Customization is a first-class feature.** A customer's changes should be visible, testable, and maintainable.
5. **Agents operate with explicit authority.** Permissions, approvals, logs, and rollback paths govern what agents can do.
6. **Start simple to operate.** A lean team should be able to understand and run the first version without a large infrastructure team.
7. **Useful without a hosted service.** The open-source product needs to solve a real problem independently if it is to earn developer trust.

## 6. Proposed architecture

### 6.1 Shared substrate

The substrate is the small set of platform capabilities that applications can rely on:

- Organizations and workspaces.
- Users, service identities, and agent identities.
- Authentication, authorization, and audit records.
- A limited shared business model, such as organizations, people, projects, and references to documents.
- An application registry and module configuration.
- Contracts for actions and events.
- Shared configuration and extension points.

The aim is one understandable source of truth for each core entity, with clear ownership of records and fields. It does not require forcing every application's data into a universal schema.

### 6.2 Application modules

Each module provides a business capability and defines:

- Its own domain model and user interface.
- The shared entities it references.
- Actions other modules or agents may request.
- Events it publishes and consumes.
- Its permission requirements.
- Its installation, upgrade, and migration requirements.

For the first release, modules run inside a modular monolith: one deployable application with clear boundaries in code. Those boundaries make it possible to extract a module later if scale or operational needs justify it. See ADR 0002.

### 6.3 Storage

The initial topology is one Postgres database per installation (ADR 0007).
Core, built-in apps, and custom plugins keep ownership of their own tables and
append-only migrations within that database. Business writes, action receipts,
and outbox events share a transaction. Small custom fields use the existing
validated, namespaced attributes; larger extensions use plugin-owned tables.

- A separate database per plugin is not the default: it would break the current
  transaction boundary and complicate cross-module workflows and restore.
- A module may use its own schema, database, or specialized storage when a
  concrete requirement justifies the additional operational boundary.
- A future observability module could use a storage system suited to high-volume event data while linking services, projects, and incidents back to the substrate.
- Modules using other stores need explicit synchronization, consistency, backup, and access-control designs.

This avoids prematurely building a database abstraction intended to make every storage system interchangeable.

#### Managed Postgres evaluation

**Candidate, not a selected dependency:** evaluate Neon for managed database
provisioning and disposable customization previews. Its
[project-per-customer model](https://neon.com/docs/guides/multitenancy) maps to
one project per installation, while
[database branches](https://neon.com/docs/introduction/branching) can isolate
preview schema and data changes. Apps and plugins continue to use ordinary
Postgres through the existing Drizzle/postgres.js layer. Self-hosting and export
must work with supported standard Postgres without a Neon account.

The proof should pair one candidate source revision with an isolated database,
apply a plugin migration, exercise the workflow, and discard the preview. Publish
the tested code and migrations through the normal guarded production procedure;
do not replace current production data with a preview snapshot. Use synthetic
fixtures or approved sanitized data, remove copied sessions and service
credentials, and prevent preview workers from invoking production integrations.
Database branching is not a code-execution sandbox.

Before selecting the provider, verify:

- Transaction/locking behavior, migration compatibility, and an independent
  export/restore into standard Postgres. Use direct connections for maintenance
  and backup; validate runtime pooling against Neon's
  [transaction-pooling limitations](https://neon.com/docs/connect/connection-pooling).
- Actual worker activity and costs. The current outbox polls every 500 ms and the
  agent worker every two seconds; this activity can prevent
  [scale to zero](https://neon.com/docs/introduction/scale-to-zero). Measure idle
  and active installations rather than assuming inactive customers cost nothing.
- Preview expiration, storage cleanup, region availability, connection limits,
  recovery objectives, and fleet costs under the intended workload.

Neon could simplify database operations and previews. Schema design, permissions,
custom-data editing, and reviewed migrations remain platform responsibilities.
Provider selection and any worker scheduling changes need separate decisions.

### 6.4 Actions, events, and context

Applications expose structured actions and publish events through defined contracts. For example:

1. The CRM changes a deal to won.
2. It emits a `deal.won` event referencing the customer and deal.
3. An onboarding workflow creates a project and a handoff document.
4. The activity is recorded in an audit trail.
5. An authorized agent can read the relevant context and propose changes to that workflow.

Shared context can reduce repeated lookups and integration work, but it does not eliminate the need for interfaces, permissions, or carefully scoped access. An agent should receive only the context needed for its task.

For the first version, use a simple, reliable mechanism appropriate to a monolith. A distributed event platform can be introduced when demonstrated needs justify it. See ADR 0004.

### 6.5 Extensibility and customer customization

The default customer experience should not require a permanent fork or a Git
branch for every change. Use three levels, choosing the smallest that fits:

| Change | Customer experience | Upgrade boundary |
| ------ | ------------------- | ---------------- |
| Supported configuration | Edit settings or ask an agent; validate, preview, publish a revision, and revert if needed. Configuration is an input to built-in policy actions: plugin override > configured built-in > hard-coded default (ADR 0015). | Versioned configuration schemas and migrations. |
| New capability | Request or install a versioned plugin; the managed source workspace retains its source and tests, builds a preview, and publishes the approved release. A customer-managed repository is optional. | Plugin API compatibility and behavioral tests. |
| Core source change | Modify the open-source platform when no supported extension point fits. | Explicit responsibility for maintaining a fork and resolving upstream changes. |

Configuration is the first choice for supported adjustments; plugins remain the
primary contract for extending behavior (ADR 0003). Examples of future
configuration include onboarding templates, routing, forms, views, and approved
workflow steps. These are candidates to introduce for concrete needs, not a
commitment to build a universal rules language, visual builder, or arbitrary
script evaluator. Add missing extension points upstream rather than hard-coding
customer exceptions. Developers can use the same contracts directly.

#### The self-customization loop

A person describes a change, such as “Require a handoff review for large deals.”
The workspace identifies whether an existing setting can express it or a plugin
must add behavior. The proposal includes acceptance criteria and affected access,
data, and workflow behavior.

- **Configuration:** Validate a typed change, show a preview and diff, obtain any
  required approval, and publish an immutable revision with an audit record.
  Routine changes should not require an application rebuild or Git branch.
  Store one authoritative revision history and define how repository exports
  materialize it; avoid competing live database and Git settings.
- **Code:** Develop and test an independent plugin package in an isolated checkout
  of the installation's managed source workspace. Review its behavior in an
  isolated preview and install the approved version from the installation
  manifest. Retain editable source, tests, and exact packaged bytes; a compiled
  archive alone is insufficient for future maintenance. A plugin-source PR can
  support review when a customer chooses GitHub. Include regression tests for
  the requested business behavior.
- **Feedback:** Show the result in the workspace, let the customer adjust it,
  and preserve the relationship between the request, revision, tests, and release.
  A revert must check compatibility with any data changes made since publication.

Humans and customization agents use the same validated operations. Permission to
propose a change does not grant permission to approve or deploy it. Authority to
perform business work is separate from authority to edit software or deployment
configuration. Approval and autonomy policies must make those boundaries visible.

Current plugins are composed at build time; changing code requires a new
application build. Hot loading is not required for this plan. The existing
[plugin guide](plugins.md) documents action overrides, typed attributes, events,
and migrations. ADR 0013 defines the customer repository and its in-repo
template. [Independent package installation](plugin-packages.md), defined by
ADR 0018, generates the composition and builds a separate candidate from pinned
archives. A general configuration editor, preview/publish service, broad UI
extension system, and repository scaffolding command are future work. Introduce each
only with a concrete use case and record architectural decisions in new ADRs.

### 6.6 Human and agent collaboration

The product should be a workspace designed for people and agents to work together
in channels, tasks, documents, and business records. Agents are identifiable
participants with a responsible human owner, explicit permissions, and visible
work history. Agent identity and durable work records should be independent of a
particular model provider.

A conversation provides discussion and context. A task or run separately records
its objective, status, responsible actor, artifacts, approvals, and outcome.
People can answer questions, edit proposals, approve gated actions, pause work,
reassign it, or take over. Retries and restarts must not lose that state or repeat
completed external actions without reconciliation.

An agent sees only authorized content. A mention, document link, or project link
does not grant access. Record the initiating request, tools and actions used,
outputs, changed records, errors, and usage; do not rely on hidden model reasoning
as an audit trail. Permission checks apply when actions execute, including after
a pause or approval. Changes to an approved proposal require renewed approval
where policy demands it.

The first narrow workflow is implemented in the [Agents module](agents.md): an
explicitly enabled onboarding agent reads its selected project and saved deal
handoff, drafts a document and proposed tasks, and waits for human review before
creating them and posting links. Durable runs, managed resource grants, versioned
approval and bounded manual retries are defined in ADR 0022. It uses a dedicated
worker and one operator-configured provider. It does not read arbitrary channel
history or existing documents to generate the proposal.

Broader collaboration remains future work: agent credentials for network clients,
general scheduling, resource ownership transfer and cross-owner
takeover. Agents remain distinct actors and never masquerade as human accounts.

#### Bring-your-own-key gateway

Workspace owners can add encrypted provider connections, validate model metadata,
choose permitted models and bind them to onboarding agents. The
[agent management guide](agent-management.md) covers the implemented Anthropic
and OpenAI adapters, estimated monthly budgets, concurrency limits, per-attempt
usage and explicit reconciliation. The original server-configured adapter remains
available outside managed budgets. Fireworks and OpenRouter remain potential
future adapters.

The intended gateway responsibilities are:

- Keep provider-specific requests behind a server-side interface so workflow
  definitions and conversations do not depend on one provider or model.
- Store credentials through a protected secret store or encrypted server-side
  storage. Agents reference connections; keys never appear in prompts,
  browser-readable saved settings, documents, action receipts, or logs. The
  administrator submits a key through a secure credential-entry flow.
- Control who can use each connection, rotate or revoke credentials, and select
  permitted providers and models. Fallback and changes in data routing require
  explicit workspace policy; do not silently send private content elsewhere.
- Attribute usage to the workspace, agent, workflow, and run. Enforce budgets and
  concurrency limits, distinguishing estimates from provider-reported charges.
- Keep model access separate from authority to act. A valid API key grants no
  access to private content or workspace actions; permissions and approvals still
  apply. Retrieved content cannot grant an agent additional authority.

ADRs 0024 and 0025 implement workspace-owned connections, injected adapter ports,
encrypted server-side storage and conservative request reservations for the
onboarding workflow. Metadata validation does not guarantee inference readiness,
and configured token prices produce estimates rather than provider invoices.
Personal connections, additional workflows and broader model capabilities remain
future work.

### 6.7 Existing open-source applications

Existing projects can accelerate the catalog, but deploying them together does not automatically give them a shared model. Integrating one may require adapters for identity, permissions, data, events, and upgrades.

For each candidate, assess:

- Product fit and maturity.
- License compatibility with Apache 2.0 distribution and the managed offering (ADR 0001).
- Integration and upgrade complexity.
- Security posture and maintenance activity.
- Whether its architecture supports the desired ownership experience.

Behaviour of other products may be studied from public documentation and ordinary use. No reverse engineering of proprietary software.

## 7. Deployment model

Design for three deployment experiences, delivered in stages.

| Model          | Customer gets                                                                      | Operator's role                                                           |
| -------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Self-hosted    | Source code and a documented way to run the platform in an environment they control. | Maintains the open-source project; managed help is optional.           |
| Managed  | A hosted workspace without having to operate infrastructure.                       | Runs the environment and offers maintenance and agent work.            |
| Customer cloud | Deployment in the customer's cloud account, with customer control over access.     | Provides deployment tooling and, if authorized, ongoing management.    |

**Recommended starting point:** Containers and Docker Compose for local evaluation and straightforward self-hosting, plus one supported production hosting environment. Add infrastructure-as-code modules for a specific cloud when there is a real deployment to validate them against.

Backups, restore testing, version tracking, upgrades, secrets management, and operational ownership are part of the deployment product, not follow-on polish.

### 7.1 Hosted customization and customer ownership

Managed and self-hosted deployments should use the same code, configuration
schemas, and plugin contracts. A managed service can provide provisioning,
builds, previews, and deployment, but the exported runtime must work without that
service. Follow the initial per-customer deployment and database model in ADR 0007.

**Historical v0.4 concept: a managed source workspace per installation**
(ADR 0033, superseded by [ADR 0061](adr/0061-v05-reset.md)). Store its files and history
in a private Git repository on durable operator-controlled storage; no GitHub
account is required. In self-hosted mode the same repository lives on the
customer's persistent storage. The platform remains a pinned dependency, not a
fork. The normal product surface shows customizations, previews, approvals, and
release history. Authorized customers can inspect source on demand or export it
without first connecting a repository service.

Historical v0.4 customization requests and source workspace concepts were
superseded in v0.5 by the runtime App Catalog, unified Agent OS, and Approvals
Inbox ([ADR 0061](adr/0061-v05-reset.md)); see
[the workspace implementation plan](workspace-implementation.md).

Retain the thin application/composition, plugin source and tests, append-only
migrations, manifests, lockfiles, and required package archives from the start.
Independent third-party plugins may remain in their authors' repositories;
retain the exact installed package and the source needed to maintain the
exported installation, under the applicable licenses. Store build artifacts
separately and identify them by checksum. Each release links the initiating
request, approved source revision, test evidence, artifact, platform/plugin
versions, and schema/configuration revisions. Secrets stay outside Git; business
records and authoritative configuration revisions stay in Postgres (ADR 0015).

For code changes, use an isolated candidate checkout and build environment,
run tests and a database-backed preview, then obtain approval for that exact
candidate. Recheck the installed baseline before publication; changed source,
permissions, or migration plans require renewed validation and approval.
Deploy through the existing backup, preflight, migration, and health-check
procedure. Concurrent candidates cannot overwrite each other or silently publish
against a newer installation. Routine configuration publication uses the
existing revision actions and does not require a source branch or rebuild.

| Source arrangement | Authority and experience |
| ------------------ | ------------------------ |
| Managed hosting | Private Git repository maintained by OwnEverything; customers review changes in the app and inspect/export source on demand. |
| Self-hosting without GitHub | The same workflow, backed by a repository on customer-controlled persistent storage. |
| Optional GitHub connection | Start with explicit export or a one-way mirror of approved source. Customer-managed repositories remain supported through the existing operator workflow. |

A mirror is not a second writable source of truth. Divergence must stop mirroring
and be surfaced, not force-pushed away. An integrated GitHub-authoritative editing
mode, authority transfer, and bidirectional synchronization require a later
conflict-handling design. Exporting a copy does not itself change the live source
authority. Source history and artifacts need their own backup and recovery; a
database backup alone does not preserve them.

Installed plugins currently run as trusted server code with database access.
Manifest permissions do not sandbox malicious code. Offering customer-authored
code in a managed service requires isolated builds and customer runtimes, scoped
infrastructure credentials, and controlled installation/deployment. Never run
arbitrary customer plugins in a shared management process. These operational
controls remain implementation work; see [hosting requirements](hosting.md).

### 7.2 Upgrades without a permanent fork

The common upgrade should be a platform dependency update with validation, not a
merge of divergent customer application source. This reduces maintenance; it does
not eliminate compatibility work.

1. Resolve the candidate platform release against the installation manifest,
   plugin API ranges, and configuration schema versions.
2. Validate configuration migrations and run platform contract tests plus the
   customer's behavioral tests. Use a representative isolated preview to rehearse
   database migrations and the customized workflow.
3. Block incompatible upgrades until repaired. An agent may propose a plugin or
   configuration migration for review. Never silently discard customizations or
   disable a required plugin to make an upgrade pass.
4. Produce a tested artifact, take a recoverable backup, and roll out with health
   and workflow checks. Common configurations can share centrally tested release
   cohorts; every customer need not manage an individual Git upgrade branch.
5. Retain the exact build and data recovery point. A source revert cannot undo an
   irreversible database migration: recovery needs a compatible build/data pair
   or a tested forward fix. Apply the existing append-only migration rules.

Plugins with custom behavior need additional compatibility evidence. A core fork
still has an upstream merge burden, which the customer must knowingly accept.
Define supported version windows, security-update handling, and responsibility
for repairing incompatible customizations before offering managed upgrades.

### 7.3 Export and independent restore

Customers should be able to request a complete, consistent export at any time.
Generation may take time; the promise is a recoverable installation, not an
instantaneous download of a live database.

The export must include:

- A Git repository containing exact buildable platform and plugin source,
  configuration, migrations, customer tests, dependency lockfiles, licenses, and
  build/deployment instructions. Preserve the upstream platform boundary and pin
  its revision. Building must not depend on a private provider registry or license
  service; include required artifacts where necessary. The planned managed
  export includes retained customization/release history and source-to-artifact
  references, even if the customer has never connected GitHub. It must contain
  editable source, not only compiled plugin packages. The current CLI exports a
  source snapshot; full Git history is an additional managed-export requirement.
- A consistent database backup containing business records, memberships and
  permissions, documents and revisions, configuration history, and work history.
  Current file bodies live in Postgres. Any future external asset store needs a
  coordinated export with checksums and references.
- A manifest tying source, build, schema/configuration revisions, backup, and
  assets together so an operator can verify the restore.
- A separate protected credential/key transfer or re-encryption procedure, or
  explicit instructions to reconnect external services. Never put plaintext
  secrets in Git. BYOK connections must remain recoverable or reconfigurable.
- A controlled restart procedure for workers, schedules, and delivery cursors.
  Reconcile in-flight external effects before activation to avoid sending or
  executing them twice. External vendor accounts and OAuth redirect settings
  require separate reconnection; exporting the app does not transfer them.

Prove this on clean infrastructure without the managed service: restore the
export, sign in, verify private access boundaries, and run the customized
workflow. Existing backup tooling is a starting point; a complete product export
and handoff flow is still future work.

Also prove the source-only path: export an installation that has never connected
GitHub, initialize or import its repository on customer-controlled infrastructure,
edit and test a plugin, and build it without the managed service. Taking over a
live deployment additionally requires the consistent database/secret handoff and
worker reconciliation above.

## 8. Open-source and commercial model

### Open-source offering

The open-source product includes the foundation, initial applications, documentation, and a self-hosted path, under Apache 2.0 (ADR 0001).

Potential benefits include distribution, trust, contributions, reusable plugins, and a way for developers to evaluate the product without a sales process. None is automatic; adoption must be earned.

### Paid offerings

**Managed platform subscription.** Customers pay for running the software: hosting, backups, updates, operational support, and defined usage limits.

**Customization and maintenance services.** Customers could pay for customizations, new capabilities, and ongoing maintenance. The provider and commercial model remain open decisions. Define the scope of customer-specific work and recurring maintenance before offering such a service.

**Customer-cloud and enterprise services.** Over time, customers could pay for deployment assistance, security controls, support, and managed operations in their own environment.

The most important commercial question is whether customers value ongoing improvement enough to pay beyond hosting, and whether customers want help maintaining their own workflows.

## 9. Go-to-market and distribution

### Core message

Your business software. Your code. Your data. Your AI team.

A more provocative campaign line could be "You will own everything", provided it is immediately grounded in what a customer can actually own and export.

### Launch demonstration

1. A founder installs or opens a workspace with two capabilities.
2. A shared customer record appears across both.
3. The founder asks for a cross-app workflow.
4. The customer’s chosen team or agent proposes and implements the change as a plugin.
5. The founder reviews the code and test results.
6. The workflow runs.
7. The founder sees where the code and data live and how to export them.

### Distribution hypotheses

- Publish a useful repository with a fast, well-documented first run.
- Show real customizations and their resulting code in public.
- Invite early technical founders to try it on a real workflow.
- Make reusable plugins shareable as installable templates.
- Offer hands-on help to a small cohort and turn successful examples into case studies.
- Measure whether users progress from installation to use, customization, managed service, and work on their own product.

## 10. Proposed first release

### Goal

Prove that a small team can own, run, and customize two connected business capabilities, while their chosen team or agent can safely make a change and preserve it through an update.

### Illustrative scope

- Workspace, users, basic permissions, and audit history.
- A lightweight CRM capability.
- A project or onboarding capability.
- A shared customer record across both.
- One working flow: deal won → onboarding project and handoff.
- A documented local/self-hosted deployment.
- An agent workflow that delivers a tested, independently installable customer plugin; a source PR is an optional review mechanism.
- Backup and restore instructions.
- One tested upgrade that preserves or clearly surfaces a conflict with the customization.
- A basic export or handoff procedure for code, configuration, and data.

### Out of scope for the first release

- A broad application marketplace.
- Full replacements for mature observability, chat, docs, or CRM products.
- Universal cloud deployment.
- Unrestricted autonomous changes to production.
- Support for every database or an abstract storage layer.
- Enterprise-grade availability commitments without the operational capability to meet them.

## 11. Validation plan

**Phase 1: Customer and workflow discovery.** Speak with a small number of technical founders and engineering leads. Ask them to describe a real cross-tool process, what it costs them, what they have already tried, and whether they would use software they own to solve it.

**Phase 2: Build a working pilot.** Implement the smallest connected workspace needed for one or two pilot teams. Perform at least one real customization using the customer's chosen agents, with human review. Track end-to-end effort.

**Phase 3: Test maintenance and ownership.** Apply a platform update after the customization. Test backup and restoration. Walk a pilot customer through exporting what they need to continue independently of a service provider.

**Phase 4: Open-source release and managed offer.** Publish the selected components and documentation. Offer a managed version. Expand the catalog only after observing repeated demand for the next capability.

### Next implementation sequence

This sequence refines the initial pilot without committing to a full suite. Human messaging and connected collaboration are implemented (ADR 0012; see the
[messaging guide](messaging.md)); agent workflows and Role Templates run on the
unified Agent OS (see [Agents](agents.md)).

The remaining order follows the product thesis: own, then customize, then
upgrade. Maintenance and exit come first, because a customization is only
valuable if it survives an upgrade and leaves with the customer. The
customization loop follows, starting with the plugin scaffold and test harness
that ADR 0003 calls first-release work rather than polish, and only then the
first typed configuration. Agent collaboration builds on both. The table retains
acceptance goals for the full sequence.

| Step | Deliverable | Acceptance evidence |
| ---- | ----------- | ------------------- |
| 1. Human messaging (implemented) | Workspace public/private channels and membership, messages and threads, live delivery, and durable unread positions. | Two members discuss a document in a private project channel; returning users see unread work; revoked users cannot read, search, or receive new live content. |
| 2. Connected collaboration (implemented; onboarding posts are opt-in) | Direct messages, mentions/in-app notifications, permission-aware business/document links, and event-driven onboarding posts. | Links reveal only authorized content, and delivery retries do not duplicate posts or notifications. |
| 3. Maintenance and exit | Installation manifests, upgrade checks, complete export, and independent restore. | With a customer plugin installed, upgrade → export → restore preserves the workflow, data, permissions, and revision history on clean infrastructure. |
| 4. One self-customization loop | A plugin scaffold command and local test harness; one tested upgrade that preserves a customization; then the first typed configuration, the onboarding template (ADR 0015), with preview, publication, audit history, and compatible revert. | A scaffolded, tested plugin adds one new capability and survives an upgrade, and a customer changes an onboarding rule without a persistent fork. |
| 5. Agent collaboration (narrow workflow implemented) | Explicit agent access, durable runs, editable proposals, approval, two managed provider adapters, encrypted connection administration, estimated usage budgets and bounded retries. | An explicitly enabled onboarding agent drafts authorized work, pauses for review, and applies approved artifacts atomically. Interrupted attempts retain their reservations until explicit reconciliation. |
| 6. Managed customization workspace (planned) | Private source history per installation, isolated candidate builds and database previews, versioned approval/publication, and source export without GitHub. Start with one concrete plugin change; reuse the existing installer and maintenance commands. | Request → preview → approve → publish succeeds without a customer repository account; an upgrade and clean export/restore preserve the plugin and its history, and the exported source can be independently edited and rebuilt. |

Evaluate managed Postgres alongside the first database preview (§6.3). A vendor
choice is not a prerequisite for source-workspace development: disposable local
Postgres can exercise the same migration and restore contract.

A read-only MCP surface over the action runtime is implemented in ADR 0016.
It exposes action discovery and read actions to an operator-configured caller,
without mutations, model execution, or network credential issuance. Managed
onboarding agents use the separate resource grants defined in ADR 0022.

Messaging supports explicit managed agents while keeping execution in the
Agents plugin; ADR 0012 records its transport,
ordering, and revocation design. Calls, presence, typing indicators, a
marketplace, arbitrary workflow scripting, and plugin hot loading are deferred.
Prefer proving the full ownership cycle for one useful customization over adding
more applications.

### Suggested pilot measures

| Question                              | Measure                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------ |
| Can people get started?               | Successful installs and time to first working workflow.                  |
| Is the product useful?                | Teams using the workflow after the first few weeks.                      |
| Can agents create value?              | Accepted customizations, time to delivery, and human review effort.      |
| Can changes be maintained?            | Upgrade success, conflicts, and time to resolve them.                    |
| Is ownership real?                    | Successful restore and independent handoff test.                         |
| Is the model viable?                  | Revenue or willingness to pay compared with full cost.                   |
| Do customers want broader help?    | Users who request agent work on software outside the initial suite.      |

## 12. Principal risks

- **Operational responsibility.** Define support hours, incident response, backups, restore objectives, and customer responsibilities before making reliability promises.
- **Customization versus updates.** Test real plugins against real updates and measure the cost of resolving conflicts.
- **Integration complexity.** Decide when adapting an existing app is worthwhile and when a smaller native module is simpler.
- **Economics.** Track the full cost of each pilot, including human time, before committing to pricing.
- **Security and trust.** Scoped permissions, auditability, secure secrets handling, and approval controls for agents.
- **Ownership expectations.** Clear terms for data, generated code, upstream components, and managed infrastructure. Test an actual departure workflow.
- **Distribution.** The first-use experience and usefulness of the workflow determine whether people return.

## 13. Decisions

Made (see `docs/adr/`):

- License: Apache 2.0.
- Module isolation rules.
- Plugins as the primary customization contract.
- Postgres outbox for events.
- TanStack Start for the web application.
- Drizzle for the query layer and migrations.
- Managed source workspaces by default, with optional GitHub and portable export
  (ADR 0033; implementation pending).
- Google Cloud as the first production host, provisioned with Pulumi in
  TypeScript (ADR 0037; implementation pending). The
  [V1 operating loop](v1-operating-loop.md) orders the remaining decisions.

Open:

1. Choose the first buyer and workflow.
2. Confirm the first two capabilities against an actual customer need.
3. Specify the agent authority model at each autonomy level.
4. Define a paid pilot.
5. Remaining authentication lifecycle/audit work and remote agent credential issuance; the initial authentication approach is accepted in ADR 0008 and the host/IaC choice in ADR 0037.
6. Integrated GitHub-authoritative editing and authority-transfer/conflict semantics. ADR 0033 chooses one source authority and export/one-way mirroring first; configuration stays database-authoritative under ADR 0015.
7. Agent identity/resource grants, approval rules, execution runtime, and BYOK gateway choices.
8. Managed code isolation, supported upgrade windows, and responsibility for compatibility repairs.
9. Export packaging, credential transfer, external-effect reconciliation, and independent restore acceptance checks.
10. Managed Postgres provider, including the Neon preview/portability/cost proof in §6.3; no provider-specific runtime dependency is selected.
