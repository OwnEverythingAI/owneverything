# 0104. Guided Desktop workspace imports

Proposed on 2026-12-26. Extends ADRs 0088, 0094, 0099 and 0102.

## Context

The generated Local Mode owner may have no credentials the user knows. A successful database restore and a usable Desktop connection are two separate outcomes. Asking for a local password, a console cookie and a workspace ID obscures both the scope of the transfer and the recovery path.

## Decision

1. Offer **Bring in a teammate** in local Projects and in Settings. Explain that the entire workspace database moves. A workspace invitation is a separate owner action. The local copy remains independent after transfer.
2. Check the local database before opening a browser. Initially require a single owner. Block unsupported Studio media, publisher connections and encrypted publishing checkpoints. A database archive alone cannot transfer external media bytes.
3. Use the system browser and a loopback callback with state and S256 PKCE. The verified console owner selects a fresh, compatible destination and authorizes one import. The native host exchanges the code and passes the scoped grant to the sidecar. Keep passwords, the verifier, the grant and database keys out of the renderer and pairing record.
4. Recheck eligibility with the verified address before requesting maintenance. Stop the local web runtime for export. Check the restored staging copy again, remap the generated local owner in that copy only, and retain its ID. An existing personal owner must match the verified address. Clear ephemeral sessions, remap the organization and re-encrypt supported secret fields with the destination keys.
5. Record the destination origin when upload starts. Record confirmed success separately before attempting pairing. Use the existing workspace OAuth flow to connect and open Team & Access. Match the origin because Desktop can assign a different connection ID. The legacy manual invocation supplies a per-import idempotency key when requesting a personal token. If that request fails or its secret is unavailable, continue with browser pairing.

## Consequences and recovery

The source database remains on this computer. Edits made there after the move do not sync. Local checkouts and device settings stay on the device. Until an archive can also carry and verify external objects, affected workspaces must keep using Local Mode.

On **Finish Cloud pairing**, reconnect to the saved origin without exporting again. If the upload response was lost, **Check Cloud import** shows the attempted destination. Inspect it before deciding whether to pair or start a new move. Pairing a different origin preserves the recovery record. When a transfer fails after Local Mode pauses, start Local Mode again to use the original copy.

## Verification

Run `pnpm --filter @owneverything/desktop test`, the native suite from the macOS CI workflow and the web integration test in `apps/web/src/server/desktop-cloud-migration.test.ts` with a disposable PostgreSQL test database. Also test a real restore, cancel pairing, relaunch Desktop and verify that pairing resumes with one import. Check the owner's independent console sign-in before sharing an [Editor invitation](../team-access.md).
