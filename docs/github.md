# GitHub intake

The GitHub module records pull requests, issues, releases and workflow runs
from your repositories' signed webhooks and links them to Projects tasks and
Support tickets. A merged pull request linked to a task emits an event that an
[automation](automations.md) can use to move the task. See
[ADR 0049](adr/0049-github-intake.md) for the decision.

It only receives. It never calls GitHub: no comments, status checks, pull
request creation or API reads, and no OAuth. Outbound calls are future work
behind the experimental `github.client` port.

## Configure

1. Generate a webhook secret of at least 32 characters (for example
   `openssl rand -hex 32`). Keep it out of source control and the database.
2. Set server-side environment for the reference app. The secret is bound to
   the one workspace named by `OWNEVERYTHING_ORGANIZATION_ID`:

   ```sh
   OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace
   OWNEVERYTHING_GITHUB_WEBHOOK_SECRET=<64 hex characters>
   ```

   Missing or invalid configuration returns 503 and is never echoed. A
   customer composition calls
   `createGitHubWebhookHandler(runtime, { organizationId, secret })` from
   `@owneverything/mod-github/webhook` from its own route.
3. Stop writes, run the normal migration procedure (`pnpm auth migrate` in a
   configured development installation), and restart.
4. As a workspace owner, open **GitHub → Repositories**, choose **Connect a
   repository** and enter the owner and repository name. Optionally enter the
   webhook's ID (shown in the webhook's URL on GitHub) so deliveries from any
   other hook are rejected.
5. On GitHub, add a webhook to the repository (or organization, or app):
   - Payload URL: `https://<your workspace>/api/github/events` (shown in full
     under **GitHub → Repositories**)
   - Content type: `application/json`
   - Secret: the value from step 1
   - Events: **Pull requests**, **Issues**, **Releases** and **Workflow runs**
6. GitHub sends a `ping`, which returns 200. Open or edit a pull request and
   confirm it appears under **GitHub → Pull requests** before relying on it.

Owners can open a repository under **GitHub → Repositories** to stop accepting
its deliveries or turn off automatic linking at any time. Deliveries for a
disabled or unconnected repository are rejected and not recorded.

The GitHub sidebar lists everything recorded under **All activity** and by
kind under **Pull requests**, **Issues**, **Releases** and **Workflow runs**.
Each list can be filtered by repository, and All activity, Pull requests and
Issues also by state. Lists show new deliveries as they arrive.

## What is recorded

| GitHub event   | Actions recorded                                                                                              | Stored                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `pull_request` | opened, reopened, closed (merged or not), edited, synchronize, ready_for_review, review_requested, review_request_removed | number, title, body (≤4,000 characters), state, draft, merged, author, URL, branch, head SHA, requested reviewers |
| `issues`       | opened, reopened, closed, edited                                                                              | number, title, body (≤4,000 characters), state, author, URL                               |
| `release`      | published                                                                                                     | tag, name, `target_commitish`, author, URL                                                 |
| `workflow_run` | completed                                                                                                     | workflow name, run number, conclusion, branch, head SHA, actor, URL                        |

Any other event or action returns 202 and is ignored. Diffs, review comments,
release notes and full payloads are never stored. Bodies are external content:
the record panel shows them as received and marks truncation.

Deliveries are deduplicated by `X-GitHub-Delivery` and by event identity
(repository, number or ID, action, action timestamp and, for review requests,
the reviewer). An older delivery never overwrites newer state, and a merged
pull request stays merged.

### Responses

| Status | Meaning                                                                                 |
| ------ | --------------------------------------------------------------------------------------- |
| 200    | Recorded (or already recorded) after the transaction committed; `ping` also returns 200 |
| 202    | Event or action not recorded by this module                                             |
| 400    | Malformed payload or missing delivery ID; field paths and codes only                   |
| 401    | Missing or invalid `X-Hub-Signature-256`                                                |
| 403    | Repository disabled, or delivery from an unexpected hook                                |
| 404    | Repository not connected                                                                |
| 413    | Body larger than 1 MiB                                                                  |
| 415    | Not `application/json`                                                                  |
| 503    | Not configured, or not recorded; redeliver from GitHub                                  |

## Linking

With automatic linking on, the branch name, title and body of pull requests
and issues are scanned for:

- `task:<task id>` and `ticket:<ticket id>`, using the record's ID;
- task identifiers such as `ONB-12` (ADR 0046): uppercase in titles and
  bodies, any case in branch names such as `feat/onb-12-export`. Identifiers
  resolve only when Projects provides `projects.task.resolve`.

Each reference is checked with Projects' or Support's own read action before a
link is written, so references to missing records link nothing. Editors and
owners can link and unlink from the record panel: **Link a task or ticket**
searches both and links the one you choose. Removing a link is
remembered: a later edit that still mentions the task does not restore it.
Links grant no access to the task or ticket.

Task and ticket panels show a **GitHub** section listing linked pull requests
and issues with their state.

## Events and automations

| Event                        | Payload                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| `github.item.changed`        | `id`, `repositoryId`, `kind`, `version`, `state`, `change`       |
| `github.pull_request.merged` | `pullRequestId`, `repositoryId`, `number`, `taskId`, `taskVersion` |
| `github.repository.changed`  | `id`, `version`, `enabled`                                       |

`github.pull_request.merged` is written once per merged pull request and linked
task, whether the link existed before the merge or was added after it. An
automation maps `taskId` and `taskVersion` onto an action's input.
`projects.task.update` accepts partial patches (`id`, `expectedVersion`, and
any subset of fields to change), so omitted fields such as `title`,
`assigneeId`, `dueDate`, and `status` retain their current values (passing
`null` explicitly clears nullable fields such as `assigneeId` or `dueDate`).
If the task changed after the event was written, the expected version no longer
matches, the update fails and the run is recorded as failed; nothing is
overwritten. Because `projects.task.update` accepts partial patches, an
automation can update `status` directly using `taskId` and `taskVersion`
from `github.pull_request.merged` without a helper wrapper action.

## Releases and Ops alerts

By convention, set an Ops alert's `release` label to the GitHub release tag
(for example `v1.2.0`). A release's record panel lists Ops alerts carrying
that label among the 100 most recently seen, when Ops is installed.

## Home and review requests

Home's **Pull requests** tab shows how many pull requests are open and lists
the ten most recently updated with their requested reviewers. Each member can
enter their own GitHub login under **GitHub → Review requests**; Home then
also counts the open pull requests that request their review. The login is not
verified with GitHub, grants nothing and is never inferred.

## Permissions

| Permission         | Roles (reference app)  | Grants                                             |
| ------------------ | ---------------------- | -------------------------------------------------- |
| `github:read`      | owner, editor, viewer  | Read items, repositories and summaries; own login |
| `github:write`     | owner, editor          | Link and unlink                                    |
| `github:configure` | owner                  | Connect and update repositories (owner role also required) |
| `github:ingest`    | none                   | The `github.events` intake service only            |

Never grant `github:ingest` to a role.
