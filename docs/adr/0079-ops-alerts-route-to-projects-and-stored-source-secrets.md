# 0079. Ops alerts route to Projects first, and sources store their own secrets

- **Status:** Accepted
- **Date:** 2026-12-10
- **Supersedes in part:** [ADR 0042](0042-telemetry-intake-and-ops-tickets.md).
  Decision 2 ("the source's secret is operator configuration on the server,
  never stored in the database"), decision 7 where it makes Support the only
  target, and decision 8 are replaced by the decisions below. Decision 4's
  service principal gains two permissions. Everything else in ADR 0042 stands:
  the version 1 webhook schema, the signature, deduplication, metadata-only
  events, the generic ticket subject, and the telemetry-store port.
- **Extends:** ADRs 0002, 0003, 0004, 0014, 0023, 0039 and 0066.

## Context

ADR 0042 turned an alert into a Support ticket. Three things about that have
not held up.

**The target.** An alert from production is an engineering incident. The work
it starts belongs with the team's tasks, in Projects, which is a starter app
that every workspace has enabled. Support is optional, and a workspace without
it could record alerts but could not turn one into work: Ops answered "Support
is not installed".

**A lost alert.** ADR 0042 decision 8 says that when Support goes away after a
source enabled automatic tickets, "ingest still records the alert for a person
rather than rejecting deliveries indefinitely". The implementation checked
only that the Support plugin was in the composition. A workspace that had
Support installed but disabled failed inside `support.ticket.create`, the
ingest transaction rolled back, the sender received 403, and no alert was
recorded. Apps are enabled and disabled at runtime (ADR 0061), so this is the
ordinary way for a target to go away.

**The secret.** A source created in the workspace did nothing until an
operator added its secret to `OWNEVERYTHING_OPS_ALERT_SOURCES` and restarted
the server. On a hosted workspace the owner has no access to that environment
at all, so alert intake could not be set up by the people who own the
workspace.

## Options considered

1. **Projects as the primary target, Support kept as a second, optional one
   (chosen).** Each source carries a task policy beside its ticket policy. The
   two are independent, so a team that wants both gets both.
2. **Replace tickets with tasks.** Simpler, but it removes behaviour that
   existing installations rely on, for no gain.
3. **One generic link table and one "target" setting per source.** Tidy, but
   it needs a data migration of `ops_alert_tickets` and a breaking change to
   `ticketIds`, `autoTicket` and `ops.alert.linkTicket`. A second table beside
   the first costs nothing to existing data.

For the secret:

1. **Generate the secret in the workspace and store it sealed in the module's
   own table (chosen).** The same AES-256-GCM primitives and key resolution
   that external apps and workspace apps use.
2. **Keep secrets in the environment and add an operator API to set them.**
   Still needs an operator, which is the problem.
3. **Store only a hash.** Enough for a bearer token, but an HMAC verifier needs
   the secret itself to recompute the signature.

## Decision

1. **A source has a task policy.** `autoTask`, `taskSeverity` and
   `taskProjectId` sit beside `autoTicket` and `ticketSeverity` on the source.
   The overridable `ops.policy.task` action applies them exactly as
   `ops.policy.ticket` does: a firing alert at or above the threshold with no
   linked task gets one. Ingest evaluates the task policy first, then the
   ticket policy. Customer policy overrides either action (ADR 0003).
   Projects validates the project through `projects.project.get` when it is
   chosen or when automatic tasks are turned on; automatic tasks require a
   project.
2. **Tasks through Projects' public actions only.** Ingest calls
   `projects.task.create` in the ingest transaction. The task's priority maps
   from severity (`info` low, `warning` medium, `error` high, `critical`
   urgent), it carries a record reference `{ module: "ops", type: "alert" }`
   back to the alert so Projects lists the alert among its linked records, and
   an automatic task starts in the project's triage queue (ADR 0066) for a
   person to accept. Links are stored in a new `ops_alert_tasks` table beside
   `ops_alert_tickets`. A link grants no task access.
3. **One task per alert.** A repeat or a reopened alert finds its task through
   `ops_alert_tasks` and opens no second one. Before creating a task, ingest
   asks Projects for a task that already references the alert
   (`projects.task.search` by reference) and links that one instead, so a task
   someone made by hand is adopted rather than duplicated. Resolution never
   closes or changes a task.
4. **A task carries the alert's title; a ticket still does not.** A task is an
   internal engineering record, read by the team that runs the system the
   alert came from, and a task named "Alert follow-up 1a2b3c4d" is useless in a
   list. So the task title is the alert title. The title is still
   sender-supplied text, and agents will read it: every control character and
   every format character is removed (zero-width and direction characters,
   soft hyphens, the Unicode tag block and the supplementary variation
   selectors, which are the usual way to hide text from a human reviewer), it
   is bounded to 200 code points, and it is only ever a plain-text title. The
   alert's text, labels and URL are not copied; the description is written by
   Ops and points at the alert. A Support ticket is
   customer-facing, so ADR 0042's generic subject and opaque reference stay
   exactly as they are. Events and receipts remain metadata only.
5. **People create or link a task.** `ops.alert.linkTask` creates a task in a
   given project, or in the source's project when none is given, or links an
   existing task, validated by `projects.task.get`. Linking an existing task
   adds the alert reference to it. It needs `ops:write` and `project:write`.
   `ops.alert.linkTicket` is unchanged.
6. **A missing or disabled target never costs the alert.** This replaces ADR
   0042 decision 8. For both targets, ingest checks that the app is in the
   composition and enabled for the workspace. If it is not, the alert is
   recorded, the delivery is acknowledged, and the task or ticket is skipped.
   The call to the target runs in a savepoint. If the target refuses the
   request, only the target's writes roll back and the result is also a skip.
   A refusal is exactly an answer of `NOT_FOUND`, `INVALID_INPUT` or
   `CONFLICT`: what was asked for is not there or will not be taken, such as
   a deleted project. Everything else is a fault: a permission the intake
   service lacks, a result that does not match the target's contract, a
   database error. A fault rolls the whole delivery back and the sender
   receives 503, which keeps the atomicity ADR 0042 decision 7 promised and
   keeps a misconfiguration from being filed quietly as "refused". A swallowed
   refusal is logged with its code and nothing else.
   The skip is stored on the alert (`taskSkipped`, `ticketSkipped`:
   `app_unavailable`, `not_configured` or `refused`), shown on the alert and
   in alert lists, and cleared when the work is created. The alert's next new
   firing delivery tries again, and a person can create the task or ticket
   from the alert at any time. A resend of byte-identical JSON does not try
   again: ADR 0042 decision 4 makes identical bytes one delivery, and its
   recorded outcome is replayed. We kept that rule rather than re-running
   skipped deliveries, because a retry key that sometimes replays and
   sometimes does not is harder to reason about than a visible note with a
   button beside it. Senders normally change the timestamp on every repeat.
   Configuration keeps its existing checks: turning on automatic tickets
   without Support in the composition still fails with "Support is not
   installed", and automatic tasks without Projects fail the same way.
7. **A source stores its own signing secret, sealed.** This replaces the
   statement in ADR 0042 decision 2 that no secret is stored.
   `ops.source.create` generates a 256-bit secret and returns it once;
   `ops.source.rotateSecret` replaces it, and the replaced secret stops
   verifying at once. Both stay owner-only, `admin` tier actions, closed to
   agents and Personal AI Connections. The secret is sealed with AES-256-GCM
   and bound, as additional authenticated data, to the workspace, the source
   row and a secret version, so ciphertext copied onto another source or kept
   from before a rotation does not open. The key is resolved from
   `OWNEVERYTHING_OPS_ENCRYPTION_KEY`, then `OWNEVERYTHING_APP_ENCRYPTION_KEY`,
   then the key derived from `OWNEVERYTHING_AUTH_SECRET`. The plaintext is
   returned to the caller of create or rotate and nowhere else: it is declared
   a secret result field, so the retry receipt omits it and a replayed request
   returns the result without it. No read action, event, log line or receipt
   carries it. Reads report only `hasSecret`.
8. **The adapter reads the sealed secret to verify, and answers every key
   alike until it has.** The webhook handler looks up the source's sealed
   secret for the one workspace the host binds, opens it, and verifies the
   signature in constant time as before. This is a read by the module's own
   adapter of the module's own table; the adapter still writes nothing and
   still calls `ops.alert.ingest` (ADR 0023 rule 5). Source keys are now
   chosen by owners and are guessable, so before the signature verifies the
   response must not depend on the key. An unknown key, a key with no secret,
   a stored secret that does not open and a wrong signature all receive the
   same 401, and a key with no secret is still checked against a decoy so it
   costs what a real check costs. Content type and payload are judged only
   after verification. The body size bound holds while reading, before
   verification, and answers every key with the same 413. Malformed keys,
   timestamps and signatures are refused before any lookup.
9. **Host-configured secrets keep working, behind stored ones.**
   `OWNEVERYTHING_OPS_ALERT_SOURCES` and the `sources` option of
   `createOpsAlertHandler` are unchanged. When a key has a stored secret, only
   the stored secret verifies it; a host binding applies only to a key with no
   stored secret. We chose this over "either secret verifies" because rotating
   in the workspace must actually retire a secret, and over "the host binding
   wins" because the secret the owner was just shown must be the one that
   works. "No stored secret" and "a stored secret that cannot be opened" are
   different answers from the store. The second, which is what a changed
   encryption key produces, never consults the host binding: otherwise a
   secret the owner retired by rotating would start verifying again. Those
   deliveries are refused with the ordinary 401 and the operator is told in
   the server log, naming the source key and no secret. We chose 401 over 503
   because 503 for a key that exists would tell an unauthenticated caller that
   it exists; the cost is that senders treat 401 as final, so the log line is
   the signal to act on. On a host with no encryption key at all,
   `ops.source.create` still registers the source, stores nothing and returns
   no secret, and that source verifies against host configuration as before.
10. **The intake service holds the permissions its policies need.** The
    `ops.alerts` service principal now has `ops:ingest`, `project:read`,
    `project:write` and `support:write`. It remains the only actor that may
    call `ops.alert.ingest`.

11. **Sender text is made storable, not refused.** Postgres stores neither a
    NUL character nor, in `jsonb`, an unpaired surrogate, and an alert that
    carried one failed on every retry. Ingest removes U+0000 and replaces an
    unpaired surrogate with U+FFFD before storing. We chose this over
    rejecting the payload in the version 1 schema: a 400 is not retried, and
    one stray character is not a reason to lose an alert.

This is additive plugin API: new optional inputs, new output fields, three new
actions (`ops.source.rotateSecret`, `ops.alert.linkTask`, `ops.policy.task`),
and one append-only migration that adds columns and a table. No data is
migrated. Every new output field has a default, so a plugin that overrides an
Ops action and returns the earlier shape still passes output validation.

## Consequences

A workspace with only the starter apps can turn an alert into assigned work,
and an owner can connect a monitoring tool without an operator: add a source,
copy the address and the secret, paste them into the tool.

A disabled or misconfigured target no longer loses alerts. The cost is that a
skip is quieter than a failed delivery: the sender sees success, and a person
has to notice the note on the alert. Skips are visible in the alert list and
on the alert, the next new firing delivery retries, and the alert offers the
task or ticket by hand.

The alert title now leaves Ops, into Projects. Anyone who can read the project
can read the title, and an agent that reads tasks will read sender-supplied
text there. The title is bounded and sanitized, and the task's description
says what it is, but a workspace that treats alert titles as sensitive should
leave automatic tasks off for that source.

An automatic task waits in triage, so an urgent incident is not in a
project's active views until someone accepts it. Owners still get the
`critical-alert` notification. A reopened alert whose task is already closed
does not reopen it or open another; that needs a decision about when a
recurrence is a new incident, and is left for later.

The database now holds signing secrets, sealed. Losing the encryption key
means rotating every source's secret, and until then those sources refuse
deliveries with 401 and a line in the server log; a database backup without
the key reveals none. Verification costs one indexed read per well-formed request
before the signature is checked, where an unknown key used to be refused from
memory. We commit to maintaining the sealed format's binding (workspace,
source, version), the stored-before-host precedence, and the rule that the
plaintext appears only in the result of create and rotate.

The app catalog still lists `defaultSourceKey` and `webhookSecret` settings
for Ops that intake does not read. They predate this decision and are left for
a follow-up, since removing catalog fields is a separate change.
