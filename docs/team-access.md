# Team access and invitations

Configure [authentication](authentication.md) and create the first owner in the
browser using the setup code from the app logs (`local` or `both` mode). The
operator CLI remains available for OIDC provisioning and recovery. Signed-in owners can then open
`/team` to invite teammates, change roles, and revoke workspace access. **Members**
lists everyone with a role you can change and a button to revoke access;
**Invitations** lists the links you created with their status. Role changes and
revocations ask you to confirm first.

- **Owner:** administers memberships and invitations, edits business records,
  and reviews and resolves the Approvals Inbox.
- **Editor:** edits business records but cannot administer workspace access.
  Editors resolve approvals only when the role map grants them approval access
  ([team approvals](approvals.md#who-can-review-and-resolve)).
- **Viewer:** reads business records. An individual document grant cannot elevate
  a viewer into an editor.

The host's permission map remains explicit. Installing a plugin does not grant its
permissions automatically. The reference map gives all three roles `member:read`
and `customer:read`, so pickers can list teammates and companies through core's
`workspace.*` actions (ADR 0014). Private document spaces add a second access check and
do not give workspace owners implicit access to every document.

## Invitations

Choose **Invite teammate**, enter an email and role, and choose **Create
invitation**. Copy the generated link and deliver
it to that person through your normal channel; no email is sent.
The link expires in seven days and can be revoked from the **Invitations** view. It is shown only when
created; if lost, revoke it and create another invitation. Treat it as a credential.

New local users enter their invited email, name and a password. Existing users sign
in first and return to `/invite` in the same tab. For company SSO, the invitation
page starts sign-in with a callback to itself. OIDC-only installations never allow
local-account creation. An existing membership is left unchanged on acceptance;
use the member role controls to change it. A forwarded token is insufficient for
an existing account: acceptance also requires that account's authenticated session.

Only token hashes are stored in invitation rows. The URL fragment is removed and
held in tab-scoped session storage during sign-in; acceptance clears it. No token
or password appears in an action receipt result or event. A successful new-account
acceptance does not sign the user in automatically.

## Membership changes

Role updates use expected versions, revoke the affected person's sessions, and
record an action receipt and same-transaction event. Removing access takes effect
for subsequent authenticated requests. An in-flight authorized request can finish.
The browser cannot demote or remove the last owner, including concurrent changes.
The operator CLI retains recovery authority and should have its own audit logging.

Business receipts and outbox events provide actor/time audit evidence for browser
administration. This is not a complete sign-in/security-event audit feed. Invitation
acceptance uses a narrow service actor; its receipt identifies the resulting user.

Review private-space access before offboarding a space owner; see
[Documents](documents.md). The current release does not transfer space ownership.

## Deployment

Run `pnpm auth migrate` before starting the new application. Core's new migration
adds membership versions and the invitation table. `/api/invitations` uses the same
origin and bounded JSON checks as other actions; configure proxy rate limits there
as well as on `/api/auth/*`. First-owner setup uses the exact-origin, bounded `/api/setup` endpoint; include
it in proxy rate limits. It requires the code from the deployment logs and closes
permanently after initialization. Password recovery remains an operator procedure.
There is no public registration endpoint or automatic domain-based membership.
