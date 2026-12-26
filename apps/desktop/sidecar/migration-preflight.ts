// Run with the bundled psql. The source transaction is always read-only.
// Recheck the exact restored snapshot before remapping or exporting any rows.
export function migrationPreflightSql(
  phase: "source" | "staging",
  guided: boolean,
): string {
  const changeOwner = guided && phase === "staging";
  return `
    BEGIN ${changeOwner ? "READ WRITE" : "READ ONLY"};
    SET LOCAL statement_timeout = '15s';
    \\getenv verified_email OE_MIGRATION_OWNER
    SET LOCAL owneverything.verified_email TO :'verified_email';
    DO $preflight$
    DECLARE
      verified_email text := current_setting('owneverything.verified_email');
      owner_id text;
      owner_email text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM public.workspace_setup WHERE organization_id = 'local')
         OR NOT EXISTS (
           SELECT 1 FROM public.memberships WHERE organization_id = 'local' AND role = 'owner'
         ) THEN
        RAISE EXCEPTION 'OE_SETUP_INCOMPLETE';
      END IF;

      -- Older workspaces have text-only Studio and no media tables.
      IF to_regclass('public.studio_assets') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM public.studio_assets WHERE status IS DISTINCT FROM 'deleted') THEN
          RAISE EXCEPTION 'OE_STUDIO_MEDIA';
        END IF;
      END IF;
      IF to_regclass('public.studio_publisher_connections') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM public.studio_publisher_connections) THEN
          RAISE EXCEPTION 'OE_STUDIO_PUBLISHER';
        END IF;
      END IF;
      IF to_regclass('public.studio_publication_attempts') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM public.studio_publication_attempts WHERE checkpoint_encrypted IS NOT NULL) THEN
          RAISE EXCEPTION 'OE_STUDIO_PUBLISHER';
        END IF;
      END IF;

      IF ${guided} THEN
        SELECT u.id, lower(u.email) INTO owner_id, owner_email
        FROM public.auth_user u JOIN public.memberships m ON u.id = m.user_id
        WHERE m.organization_id = 'local' AND m.role = 'owner';
        IF owner_id IS NULL OR owner_email IS NULL
           OR (SELECT count(*) FROM public.auth_user) <> 1
           OR (SELECT count(*) FROM public.memberships) <> 1
           OR (SELECT count(*) FROM public.workspace_setup) <> 1
           OR (SELECT count(*) FROM public.auth_account) > 1
           OR EXISTS (
             SELECT 1 FROM public.auth_account
             WHERE user_id <> owner_id OR provider_id <> 'credential'
           ) THEN
          RAISE EXCEPTION 'OE_SINGLE_OWNER_REQUIRED';
        END IF;
        IF verified_email <> '' AND owner_email NOT IN ('local@owneverything.local', verified_email) THEN
          RAISE EXCEPTION 'OE_OWNER_MISMATCH';
        END IF;
        ${
          changeOwner
            ? `
        -- Only the generated Desktop identity becomes a passwordless console
        -- owner (ADR 0088). Keep a real matching owner's existing login.
        IF owner_email = 'local@owneverything.local' THEN
          IF verified_email = '' THEN RAISE EXCEPTION 'OE_OWNER_MISMATCH'; END IF;
          DELETE FROM public.auth_account WHERE user_id = owner_id AND provider_id = 'credential';
          UPDATE public.auth_user SET email = verified_email, email_verified = true, updated_at = now()
          WHERE id = owner_id;
        END IF;`
            : ""
        }
      END IF;
    END
    $preflight$;
    COMMIT;
    SELECT 'ready';
  `;
}
