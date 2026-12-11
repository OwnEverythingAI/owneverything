# Notifications

The workspace has one in-app list for everything that needs a person:
mentions and direct messages, pending agent approvals (in `/approvals`), critical
alerts, and anything an installed plugin chooses to send. Core owns the store
and the actions; modules and customer plugins produce notifications without
depending on each other. See [ADR 0054](adr/0054-unified-notifications.md).

## Read your notifications

1. Sign in to a configured workspace. The **Notifications** icon on the left
   rail shows how many unread notifications you have from sources you have not
   muted. The count refreshes every 30 seconds while the page is visible, when
   the window regains focus and after you mark something done.
2. On Home, choose the **Notifications** tab, or open **Notifications** from
   the rail. Choose **Unread** or **All** (in the sidebar on the Notifications
   page, in the toolbar on Home) and filter by **App** and **Kind**.
3. Choose a title, or press Enter on it, to open the record in the side panel.
   Opening does not mark it done. Press `j` and `k` to move between items and
   `e` to mark the current item done.
4. Choose the check mark at the end of a row to mark it done, select several
   (the checkbox in the header selects every unread row shown) and choose
   **Mark selected done**, or choose **Mark all done**. Mark all done covers
   the chosen app, or all of them, and stops at the newest item on the
   screen, so anything that arrives meanwhile stays unread. With a **Kind**
   filter set the button reads **Mark these done** and marks only the unread
   rows shown. Marking done never changes the record itself.
5. Open **Quiet settings** (in the sidebar on the Notifications page, in the
   toolbar on Home) to mute whole apps. Muted apps are hidden from your
   notifications and the badge; their notifications are still stored, and
   unmuting shows them again.

The notifications in this list are in-app only. Nothing makes a sound, sends
email or push, or asks for desktop notification permission. Pending approvals
are the one thing delivered out of the app: when a workspace owner has
connected a Slack app, they are also posted to Slack as approval cards
([approvals](approvals.md#slack-approval-cards)).

A notification is a pointer, not a copy. It stores a short title, an optional
one-line summary and a record reference. Opening it goes through the target
module's own permission check, so if you can no longer read the record you see
the module's unavailable state and only the stored title remains.

## What produces notifications

| Source | Kind | When | Recipients |
| --- | --- | --- | --- |
| Messaging | `mention` | A message mentions you | Mentioned participants, never the sender |
| Messaging | `direct` | Someone sends you a direct message | The other participant |
| Support | `assigned` | A ticket is created for you or reassigned to you by someone else | The new assignee |
| Support | `sla-breach` | The SLA sweep records a first-response or resolution breach | The assignee, once per ticket and target |
| Ops | `critical-alert` | A critical alert opens or fires again | Current workspace owners |
| Documents | `comment-mention` | A comment mentions you | Mentioned members who can read the document, never the author |
| Calendar | `reminder` | An occurrence's reminder falls due (checked once a minute) | The organizer and member attendees who have not declined |
| Memory | `capture-attention` | A member left a selected Slack channel and the app's bot could not be identified (at most once a day per channel) | The channel's capture owner |

Mark all read in a Messaging conversation and deleting a message or document
comment also clear the matching notifications. Calendar reminders come from a
once-a-minute scheduled job; see [Calendar](calendar.md#reminders-in-the-inbox).

## Produce notifications from a plugin

Call the core helper from server code, inside the transaction of the mutation
that caused it:

```ts
import { createNotifications, type ServerPlugin } from "@owneverything/core";

// Inside an action handler, with `actions` from install() and the handler's ctx:
await createNotifications(actions, ctx, {
  source: "my-plugin",            // your installed plugin's name
  kind: "approval-requested",     // your own category
  recipientIds: [approverId],     // current members who can read the record
  title: "An approval is waiting for you",
  summary: "Quarterly vendor review",  // optional, one line
  record: { module: "my-plugin", type: "approval", id: approval.id },
  dedupKey: `approval:${approval.id}`,
});
```

- Choose recipients who can read the record. A notification never grants
  access, and core cannot check another module's permissions.
- Keep titles generic enough to stay appropriate if the recipient later loses
  access. Never put message bodies, secrets or customer content in a title.
- The dedup key is unique per recipient and source. Reuse the same key for the
  same event, so retries and repeated deliveries create one row. Include a
  version or occurrence when a later event deserves a new notification.
- Call `resolveNotifications(actions, ctx, { source, records })` (or
  `dedupKeys` instead of `records`) when the underlying item is handled
  elsewhere.
- In event subscribers, run a mutation through `execute` with a service
  principal as usual and call the helper inside it.

`notification:create` is service-only: no browser role holds it, and the
helper adds it only for the one in-process call. To change notification policy
for a customer (drop a kind, add recipients), override
`workspace.notification.create` with an explicit plugin rather than editing a
producer.

## Actions

| Action | Permission | Purpose |
| --- | --- | --- |
| `workspace.notification.create` | `notification:create` | Trusted producers notify members, deduplicated per recipient. |
| `workspace.notification.resolve` | `notification:create` | Producers mark their notifications about records done. |
| `workspace.notification.list` | `notification:read` | Your own notifications, unread or all, by source and kind, keyset paged. |
| `workspace.notification.count` | `notification:read` | Your unread count for the badge, capped. |
| `workspace.notification.acknowledge` | `notification:read` | Mark one of yours done; optional `expectedVersion`. |
| `workspace.notification.acknowledgeAll` | `notification:read` | Mark yours done through the newest one you saw. |
| `workspace.notification.preference.get/set` | `notification:read` | Your muted sources, with an expected version. |

Every change publishes `workspace.notification.changed` with notification IDs
only. Grant `notification:read` to every workspace role in your host's role map.

## Browser contribution

`@owneverything/host/notifications` exports the Notifications web module; add
it to `defineWebHost({ modules })`. Its rail count uses the optional
`WebModule.badge` contribution, which any module can provide: a label, a
declared permission and a `count(actions)` function. Dispatch
`BADGE_REFRESH_EVENT` from `@owneverything/core/web` on `window` after a change
that affects a count.

## Out-of-app delivery

[ADR 0063](adr/0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md)
names the port for alerts that leave the app `notifications.delivery`. Core
defines it, queues deliveries in `workspace_notification_deliveries` and runs
the `workspace:notification-delivery` worker loop; an adapter plugin posts.
It carries pending approval alerts (`approval-requested`), resolving outbound
credentials from `OAuthBrokerPort` (for OAuth2 workspace connections) or a
local connection secret such as `botToken`. There is one adapter (Slack). The
rows in the unified notification list above are not delivered through it. See
[approvals](approvals.md#what-posts-the-card) for recipients, credentials and
the delivery outcomes.

| Action | Permission | Purpose |
| --- | --- | --- |
| `workspace.notificationDelivery.list` | `approval:read` | Owners and editors with approval access read deliveries and their outcomes. |
| `workspace.notificationDelivery.enqueue`, `.pending`, `.claim`, `.authorize`, `.finish` | `notification:deliver` | The delivery worker only. Never add `notification:deliver` to a browser role. |

Every change publishes `workspace.notificationDelivery.changed` with the
delivery ID, kind, subject ID, status and version only.

## Not yet implemented

Out-of-app delivery of mentions, critical alerts and the other notifications
in this list, email and push delivery, per-kind muting, digests, snoozing,
retention of acknowledged rows and of delivery rows, real-time delivery and
notifications for agents.
