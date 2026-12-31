import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type {
  CapabilityProfile,
  EnvironmentKind,
  ExecutionPolicy,
  ThreadAttachment,
} from "../providers/types.ts";
import {
  ATTENTION_EVENT_KINDS,
  deriveTitleFallback,
  type ChildOutcomeSummary,
  type ChildProcessRecord,
  type ComposeDraftState,
  type DelegationBatch,
  type DelegationBatchChildStatus,
  type DeviceExecutionGrant,
  type DraftEnvironmentSelection,
  type DraftLinkedRecord,
  type EnvironmentRuntimeKind,
  type InteractionKind,
  type InteractionStatus,
  type LocalApprovalMode,
  type LocalCheckoutValidationState,
  type LocalRepositoryCheckout,
  type ManagedWorktreeBundle,
  type ManagedWorktreeBundleStatus,
  type ManagedWorktreeMember,
  type ManagedWorktreeMemberStatus,
  type MessageContentBlock,
  type MessageRole,
  type ParentFolderExclusion,
  type PausedCheckpointEntry,
  type ProjectDefaultDismissal,
  type ProjectDefaultEnvironment,
  type ProviderSession,
  type ProviderSessionStatus,
  type QueuedInput,
  type QueuedInputStatus,
  type RememberedComposerDefaults,
  type RepoRootAccess,
  type RepoRootRole,
  type RepositoryKind,
  type SpawnChildThreadSpec,
  type ThreadEnvironmentRevision,
  type ThreadEnvironmentRoot,
  type ThreadEvent,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadMessageContent,
  type ThreadRecord,
  type ThreadRecordLinkRole,
  type ThreadResolutionState,
  type ThreadSearchHit,
  type ThreadSearchMatchKind,
  type ThreadSnapshot,
  type ThreadSummary,
  type ThreadSummaryStatus,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type ThreadViewState,
  type ThreadWorkspaceBinding,
  type ToolExecution,
  type ToolExecutionStatus,
  type TurnStatus,
  type WorkspaceAuthorityPolicy,
  type WorkspaceConnection,
  type WorkspaceEnvironment,
  type WorkspaceRepository,
  type WorkspaceRepositoryWithCheckout,
} from "../types.ts";

export const BLOB_SPILL_THRESHOLD_BYTES = 32 * 1024;
export const BLOB_PREVIEW_MAX_BYTES = 4 * 1024;
export const DEFAULT_EVENT_PAGE_LIMIT = 200;
export const MAX_EVENT_PAGE_LIMIT = 500;
export const DEFAULT_MESSAGE_PAGE_LIMIT = 200;
export const MAX_MESSAGE_PAGE_LIMIT = 500;
export const MAX_SNAPSHOT_MESSAGES_BYTES = 3 * 1024 * 1024;
export const MAX_SNAPSHOT_SERIALIZED_BYTES = 4 * 1024 * 1024;
export const MAX_EVENTS_PAGE_BYTES = Math.floor(3.5 * 1024 * 1024);
export const MAX_MESSAGES_PAGE_BYTES = Math.floor(3.5 * 1024 * 1024);

const ATTENTION_EVENT_SQL_LIST = ATTENTION_EVENT_KINDS.map((k) => `'${k}'`).join(",");

interface WorkerInitData {
  readonly dbPath: string;
  readonly blobsDir: string;
}

interface WorkerRequest {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

const DEFAULT_EXECUTION_POLICY: ExecutionPolicy = {
  workspaceAuthority: {
    read: "allow",
    internal_write: "allow",
    external_effect: "confirm",
    destructive: "confirm",
    admin: "confirm",
  },
  capabilityProfile: "business",
};

const MIGRATIONS: ReadonlyArray<{
  readonly version: number;
  readonly sql: string;
}> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_connections (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('local','paired')),
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        member_role TEXT NOT NULL,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_connection_id TEXT NOT NULL,
        archived_at TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        section TEXT NOT NULL DEFAULT 'default',
        execution_policy_json TEXT NOT NULL,
        environment_kind TEXT NOT NULL DEFAULT 'workspace-only',
        environment_config_json TEXT NOT NULL DEFAULT '{}',
        origin_kind TEXT NOT NULL DEFAULT 'user',
        origin_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_workspaces (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        workspace_connection_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        connection_generation INTEGER NOT NULL,
        attached_at TEXT NOT NULL,
        detached_at TEXT,
        PRIMARY KEY (thread_id, workspace_connection_id)
      );

      CREATE TABLE IF NOT EXISTS provider_sessions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL,
        provider_version TEXT,
        remote_session_id TEXT,
        model TEXT,
        effort TEXT,
        config_generation INTEGER NOT NULL,
        environment_kind TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','idle','suspended','closed','broken')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        provider_session_id TEXT REFERENCES provider_sessions(id),
        turn_seq INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('accepted','running','waiting_interaction','completed','interrupted','failed','unknown_outcome')),
        principal_kind TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        rate_limit_reset_at TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user','assistant','system','tool_summary')),
        content_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        blob_path TEXT,
        seq INTEGER NOT NULL,
        finalized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_events (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        turn_id TEXT,
        provider_session_id TEXT,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, seq)
      );

      CREATE TABLE IF NOT EXISTS interactions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('provider_permission','desktop_confirmation','user_question','workspace_approval_link')),
        status TEXT NOT NULL CHECK(status IN ('pending','resolved','expired','cancelled')),
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        resolution_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS queued_inputs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        text TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        model_override TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','dispatched','cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tool_executions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        workspace_connection_id TEXT NOT NULL,
        canonical_action TEXT NOT NULL,
        via_tool TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        retry_key TEXT NOT NULL UNIQUE,
        input_summary_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('intent_logged','confirmed','denied','dispatched','succeeded','failed','unknown_outcome','pending_approval')),
        receipt_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_records (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        module TEXT NOT NULL,
        entity TEXT NOT NULL,
        record_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, workspace_id, module, entity, record_id)
      );

      CREATE TABLE IF NOT EXISTS thread_view_state (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        draft_text TEXT NOT NULL DEFAULT '',
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        scroll_offset INTEGER NOT NULL DEFAULT 0,
        context_rail_open INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS child_processes (
        pid INTEGER NOT NULL,
        pgid INTEGER,
        started_at_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        thread_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('running','exited','reaped')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (pid, started_at_ms)
      );

      CREATE TABLE IF NOT EXISTS device_execution_grants (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        command_identity TEXT NOT NULL,
        working_dir TEXT NOT NULL,
        config_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','invalidated','revoked')),
        granted_at TEXT NOT NULL,
        invalidated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS paused_checkpoints (
        approval_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        expected_version INTEGER NOT NULL,
        schedule_id TEXT NOT NULL,
        schedule_run_id TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        wake_agent_id TEXT,
        thread_id TEXT,
        checkpoint_json TEXT NOT NULL,
        prior_outputs_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_workspace_updated
        ON threads(workspace_connection_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_provider_sessions_thread_status
        ON provider_sessions(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_turns_thread_seq
        ON turns(thread_id, turn_seq);
      CREATE INDEX IF NOT EXISTS idx_turns_status
        ON turns(status);
      CREATE INDEX IF NOT EXISTS idx_messages_thread_seq
        ON messages(thread_id, seq);
      CREATE INDEX IF NOT EXISTS idx_interactions_thread_status
        ON interactions(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_queued_inputs_thread_status_pos
        ON queued_inputs(thread_id, status, position);
      CREATE INDEX IF NOT EXISTS idx_tool_executions_turn
        ON tool_executions(turn_id, status);
      CREATE INDEX IF NOT EXISTS idx_child_processes_status
        ON child_processes(status);
      CREATE INDEX IF NOT EXISTS idx_device_grants_lookup
        ON device_execution_grants(workspace_id, member_id, schedule_id, status);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE tool_executions ADD COLUMN args_hash TEXT;
      ALTER TABLE child_processes ADD COLUMN command_name TEXT;
      ALTER TABLE child_processes ADD COLUMN marker TEXT;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE provider_sessions ADD COLUMN capability_profile TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS threads_fts USING fts5(
        thread_id UNINDEXED,
        workspace_connection_id UNINDEXED,
        title,
        tokenize = 'unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        message_id UNINDEXED,
        thread_id UNINDEXED,
        role UNINDEXED,
        body,
        tokenize = 'unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS thread_records_fts USING fts5(
        thread_id UNINDEXED,
        workspace_id UNINDEXED,
        module UNINDEXED,
        entity UNINDEXED,
        record_id UNINDEXED,
        label,
        tokenize = 'unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS threads_fts_ai AFTER INSERT ON threads BEGIN
        INSERT INTO threads_fts (thread_id, workspace_connection_id, title)
        VALUES (new.id, new.workspace_connection_id, new.title);
      END;

      CREATE TRIGGER IF NOT EXISTS threads_fts_au AFTER UPDATE OF title, workspace_connection_id ON threads BEGIN
        DELETE FROM threads_fts WHERE thread_id = old.id;
        INSERT INTO threads_fts (thread_id, workspace_connection_id, title)
        VALUES (new.id, new.workspace_connection_id, new.title);
      END;

      CREATE TRIGGER IF NOT EXISTS threads_fts_ad AFTER DELETE ON threads BEGIN
        DELETE FROM threads_fts WHERE thread_id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages
      WHEN json_valid(new.content_json) BEGIN
        INSERT INTO messages_fts (message_id, thread_id, role, body)
        VALUES (
          new.id,
          new.thread_id,
          new.role,
          TRIM(
            COALESCE(
              json_extract(new.content_json, '$.text'),
              json_extract(new.content_json, '$.preview'),
              ''
            ) || ' ' || COALESCE(json_extract(new.content_json, '$.reasoning'), '')
          )
        );
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content_json ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
        INSERT INTO messages_fts (message_id, thread_id, role, body)
        SELECT
          new.id,
          new.thread_id,
          new.role,
          TRIM(
            COALESCE(
              json_extract(new.content_json, '$.text'),
              json_extract(new.content_json, '$.preview'),
              ''
            ) || ' ' || COALESCE(json_extract(new.content_json, '$.reasoning'), '')
          )
        WHERE json_valid(new.content_json);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE message_id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS thread_records_fts_ai AFTER INSERT ON thread_records BEGIN
        INSERT INTO thread_records_fts (thread_id, workspace_id, module, entity, record_id, label)
        VALUES (new.thread_id, new.workspace_id, new.module, new.entity, new.record_id, new.label);
      END;

      CREATE TRIGGER IF NOT EXISTS thread_records_fts_au AFTER UPDATE OF label ON thread_records BEGIN
        DELETE FROM thread_records_fts
        WHERE thread_id = old.thread_id
          AND workspace_id = old.workspace_id
          AND module = old.module
          AND entity = old.entity
          AND record_id = old.record_id;
        INSERT INTO thread_records_fts (thread_id, workspace_id, module, entity, record_id, label)
        VALUES (new.thread_id, new.workspace_id, new.module, new.entity, new.record_id, new.label);
      END;

      CREATE TRIGGER IF NOT EXISTS thread_records_fts_ad AFTER DELETE ON thread_records BEGIN
        DELETE FROM thread_records_fts
        WHERE thread_id = old.thread_id
          AND workspace_id = old.workspace_id
          AND module = old.module
          AND entity = old.entity
          AND record_id = old.record_id;
      END;

      INSERT INTO threads_fts (thread_id, workspace_connection_id, title)
      SELECT id, workspace_connection_id, title FROM threads;

      INSERT INTO messages_fts (message_id, thread_id, role, body)
      SELECT
        id,
        thread_id,
        role,
        TRIM(
          COALESCE(
            json_extract(content_json, '$.text'),
            json_extract(content_json, '$.preview'),
            ''
          ) || ' ' || COALESCE(json_extract(content_json, '$.reasoning'), '')
        )
      FROM messages
      WHERE json_valid(content_json);

      INSERT INTO thread_records_fts (thread_id, workspace_id, module, entity, record_id, label)
      SELECT thread_id, workspace_id, module, entity, record_id, label FROM thread_records;
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE threads ADD COLUMN schedule_id TEXT;
      ALTER TABLE threads ADD COLUMN schedule_run_id TEXT;
      ALTER TABLE threads ADD COLUMN agent_run_id TEXT;
      ALTER TABLE threads ADD COLUMN thread_key TEXT;

      ALTER TABLE tool_executions ADD COLUMN actor_kind TEXT NOT NULL DEFAULT 'user';
      ALTER TABLE tool_executions ADD COLUMN agent_id TEXT;
      ALTER TABLE tool_executions ADD COLUMN run_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_threads_schedule
        ON threads(workspace_connection_id, schedule_id);
      CREATE INDEX IF NOT EXISTS idx_threads_thread_key
        ON threads(workspace_connection_id, thread_key);
      CREATE INDEX IF NOT EXISTS idx_threads_agent_run
        ON threads(workspace_connection_id, agent_run_id);
    `,
  },
  {
    version: 6,
    sql: `
      ALTER TABLE messages ADD COLUMN event_seq INTEGER;
      ALTER TABLE turns ADD COLUMN client_request_id TEXT;
      ALTER TABLE queued_inputs ADD COLUMN client_request_id TEXT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_client_request
        ON turns(thread_id, client_request_id)
        WHERE client_request_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_queued_inputs_client_request
        ON queued_inputs(thread_id, client_request_id)
        WHERE client_request_id IS NOT NULL;
    `,
  },
  {
    version: 7,
    sql: `
      ALTER TABLE queued_inputs ADD COLUMN execution_policy_json TEXT;
      ALTER TABLE queued_inputs ADD COLUMN provider_id TEXT;
      ALTER TABLE queued_inputs ADD COLUMN effort TEXT;
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE threads ADD COLUMN client_request_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_ws_client_request
        ON threads(workspace_connection_id, client_request_id)
        WHERE client_request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS compose_drafts (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        connection_generation INTEGER NOT NULL DEFAULT 1,
        draft_id TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        provider_id TEXT,
        model TEXT,
        effort TEXT,
        environment_kind TEXT NOT NULL DEFAULT 'workspace-only'
          CHECK(environment_kind IN ('workspace-only','granted-folder','git-worktree')),
        folder_path TEXT,
        use_worktree INTEGER NOT NULL DEFAULT 0,
        local_approval_mode TEXT NOT NULL DEFAULT 'standard'
          CHECK(local_approval_mode IN ('standard','accept-edits','full-access')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id)
      );

      CREATE TABLE IF NOT EXISTS workspace_composer_defaults (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        connection_generation INTEGER NOT NULL DEFAULT 1,
        provider_id TEXT,
        model TEXT,
        effort TEXT,
        environment_kind TEXT NOT NULL DEFAULT 'workspace-only'
          CHECK(environment_kind IN ('workspace-only','granted-folder','git-worktree')),
        folder_path TEXT,
        prefer_worktree INTEGER NOT NULL DEFAULT 0,
        local_approval_mode TEXT NOT NULL DEFAULT 'standard'
          CHECK(local_approval_mode IN ('standard','accept-edits')),
        auto_accept_edits_opt_in INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id)
      );
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE threads ADD COLUMN member_id TEXT NOT NULL DEFAULT '';
      UPDATE threads
      SET member_id = COALESCE(
        (SELECT member_id FROM thread_workspaces WHERE thread_id = threads.id ORDER BY attached_at DESC LIMIT 1),
        ''
      )
      WHERE member_id = '';
      DROP INDEX IF EXISTS idx_threads_ws_client_request;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_ws_member_client_request
        ON threads(workspace_connection_id, member_id, client_request_id)
        WHERE client_request_id IS NOT NULL;
    `,
  },
  {
    version: 10,
    sql: `
      -- Column existence checked idempotently in #applyMigrations via PRAGMA table_info('turns'):
      -- provider_id TEXT, model TEXT, effort TEXT
    `,
  },
  {
    version: 11,
    sql: `
      -- Column existence checked idempotently in #applyMigrations via PRAGMA table_info('queued_inputs'):
      -- provider_specified INTEGER NOT NULL DEFAULT 0, model_specified INTEGER NOT NULL DEFAULT 0, effort_specified INTEGER NOT NULL DEFAULT 0
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_repositories (
        id TEXT PRIMARY KEY,
        workspace_connection_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('git','folder')),
        name TEXT NOT NULL,
        short_tag TEXT NOT NULL,
        normalized_remote_url TEXT,
        scm_host TEXT,
        external_repo_full_name TEXT,
        external_repo_id TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ws_repos_remote
        ON workspace_repositories(workspace_connection_id, normalized_remote_url)
        WHERE normalized_remote_url IS NOT NULL AND archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_ws_repos_ws
        ON workspace_repositories(workspace_connection_id, archived_at);

      CREATE TABLE IF NOT EXISTS local_repository_checkouts (
        id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL REFERENCES workspace_repositories(id) ON DELETE CASCADE,
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        canonical_path TEXT NOT NULL,
        grant_ref TEXT NOT NULL,
        is_primary_checkout INTEGER NOT NULL DEFAULT 1,
        validation_state TEXT NOT NULL DEFAULT 'valid'
          CHECK(validation_state IN ('valid','missing','grant_revoked','remote_mismatch')),
        detected_remote_url TEXT,
        current_branch TEXT,
        head_sha TEXT,
        dirty_file_count INTEGER NOT NULL DEFAULT 0,
        active_worktree_count INTEGER NOT NULL DEFAULT 0,
        last_inspected_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_local_checkouts_path
        ON local_repository_checkouts(workspace_connection_id, member_id, canonical_path);
      CREATE INDEX IF NOT EXISTS idx_local_checkouts_repo
        ON local_repository_checkouts(repository_id, member_id);

      -- environment_selection_json columns on compose_drafts and workspace_composer_defaults
      -- are added idempotently in #applyMigrations via PRAGMA table_info checks.
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE IF NOT EXISTS thread_environment_revisions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        revision_number INTEGER NOT NULL,
        environment_kind TEXT NOT NULL CHECK(environment_kind IN ('workspace-only','granted-folder','git-worktree')),
        capability_profile TEXT NOT NULL,
        local_approval_mode TEXT NOT NULL DEFAULT 'standard',
        primary_repository_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (thread_id, revision_number)
      );

      CREATE TABLE IF NOT EXISTS thread_environment_roots (
        id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES thread_environment_revisions(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        repository_id TEXT REFERENCES workspace_repositories(id) ON DELETE SET NULL,
        checkout_id TEXT REFERENCES local_repository_checkouts(id) ON DELETE SET NULL,
        role TEXT NOT NULL CHECK(role IN ('primary','reference')),
        access TEXT NOT NULL CHECK(access IN ('ro','rw')),
        resolved_root_path TEXT NOT NULL,
        repo_root_path TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        base_ref TEXT,
        managed_worktree INTEGER NOT NULL DEFAULT 0,
        worktree_removed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_env_roots_rev ON thread_environment_roots(revision_id);
      CREATE INDEX IF NOT EXISTS idx_env_roots_thread ON thread_environment_roots(thread_id);

      -- Columns on threads, provider_sessions, and thread_records plus backfill
      -- are applied idempotently in #applyMigrations via PRAGMA table_info checks.
    `,
  },
  {
    version: 14,
    sql: `
      CREATE TABLE IF NOT EXISTS delegation_batches (
        id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('confirmed','launching','partial','completed','failed')),
        max_concurrency INTEGER NOT NULL DEFAULT 2,
        child_specs_json TEXT NOT NULL,
        child_thread_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (parent_thread_id, workspace_connection_id, member_id, idempotency_key)
      );

      -- is_lead, resolution_state, and child_outcome_json on threads
      -- are added idempotently in #applyMigrations via PRAGMA table_info checks.
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE IF NOT EXISTS principal_grant_epochs (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        grant_epoch INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id)
      );

      -- Columns on provider_sessions, queued_inputs, delegation_batches
      -- plus folder-read root access='ro' backfill are applied in #applyMigrations.
    `,
  },
  {
    version: 16,
    sql: `
      -- local_repository_checkouts.deleted_at tombstone column and partial unique index
      -- are applied idempotently in #applyMigrations.
    `,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE IF NOT EXISTS principal_grant_pins (
        principal_key TEXT NOT NULL,
        grant_path TEXT NOT NULL,
        pinned_real_path TEXT NOT NULL,
        dev INTEGER NOT NULL,
        ino INTEGER NOT NULL,
        pin_error TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_key, grant_path)
      );
    `,
  },
  {
    version: 18,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_environments (
        id TEXT PRIMARY KEY,
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        description TEXT,
        runtime_kind TEXT NOT NULL CHECK(runtime_kind IN ('scratch','local-folder','git-worktree')),
        primary_repository_id TEXT REFERENCES workspace_repositories(id) ON DELETE SET NULL,
        reference_repository_ids_json TEXT NOT NULL DEFAULT '[]',
        default_local_approval_mode TEXT NOT NULL DEFAULT 'standard' CHECK(default_local_approval_mode IN ('standard','accept-edits')),
        max_local_approval_mode TEXT NOT NULL DEFAULT 'accept-edits' CHECK(max_local_approval_mode IN ('standard','accept-edits','full-access')),
        workspace_authority_json TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ws_envs_scope
        ON workspace_environments(workspace_connection_id, member_id, archived_at);

      CREATE TABLE IF NOT EXISTS project_default_environments (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        project_record_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id, project_record_id)
      );

      -- environment_id columns on thread_environment_revisions and device_execution_grants
      -- are added idempotently in #applyMigrations via PRAGMA table_info checks.
    `,
  },
  {
    version: 19,
    sql: `
      CREATE TABLE IF NOT EXISTS project_default_dismissals (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        project_record_id TEXT NOT NULL,
        dismissed_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id, project_record_id)
      );

      -- linked_records_json and from_project_default columns on compose_drafts
      -- are added idempotently in #applyMigrations via PRAGMA table_info checks.
    `,
  },
  {
    version: 20,
    sql: `
      CREATE TABLE IF NOT EXISTS parent_folder_exclusions (
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        parent_canonical_path TEXT NOT NULL,
        child_canonical_path TEXT NOT NULL,
        excluded_at TEXT NOT NULL,
        PRIMARY KEY (workspace_connection_id, member_id, parent_canonical_path, child_canonical_path)
      );

      CREATE TABLE IF NOT EXISTS managed_worktree_bundles (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        workspace_connection_id TEXT NOT NULL,
        member_id TEXT NOT NULL DEFAULT '',
        bundle_dir TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('provisioning','active','removing','removed','failed')),
        created_at TEXT NOT NULL,
        removed_at TEXT,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wt_bundles_thread
        ON managed_worktree_bundles(thread_id, status);

      CREATE TABLE IF NOT EXISTS managed_worktree_members (
        id TEXT PRIMARY KEY,
        bundle_id TEXT NOT NULL REFERENCES managed_worktree_bundles(id) ON DELETE CASCADE,
        repository_id TEXT REFERENCES workspace_repositories(id) ON DELETE SET NULL,
        checkout_id TEXT REFERENCES local_repository_checkouts(id) ON DELETE SET NULL,
        member_dir_name TEXT NOT NULL,
        repo_root_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL UNIQUE,
        branch_name TEXT,
        branch_created_by_bundle INTEGER NOT NULL DEFAULT 0,
        base_commit_sha TEXT,
        base_ref TEXT,
        status TEXT NOT NULL CHECK(status IN ('pending','created','removed','failed')),
        created_at TEXT NOT NULL,
        removed_at TEXT,
        UNIQUE(bundle_id, member_dir_name)
      );
      CREATE INDEX IF NOT EXISTS idx_wt_members_bundle
        ON managed_worktree_members(bundle_id);

      -- Column additions and thread_environment_roots CHECK widening are applied
      -- idempotently inside #applyMigrations with PRAGMA foreign_key_check verification.
    `,
  },
  {
    version: 21,
    sql: `
      -- Column additions to queued_inputs (trigger_kind, source_child_thread_id)
      -- are applied idempotently inside #applyMigrations via PRAGMA table_info checks.
    `,
  },
];

const FTS5_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export function extractFts5Tokens(raw: string): string[] {
  return raw.match(FTS5_TOKEN_RE) ?? [];
}

export function buildFts5PrefixQuery(raw: string): string | null {
  const tokens = extractFts5Tokens(raw);
  if (tokens.length === 0) return null;
  return tokens
    .slice(0, 16)
    .map((token) => `"${token.replaceAll('"', '""')}"*`)
    .join(" ");
}

function buildPlainSearchSnippet(
  rawText: string,
  tokens: readonly string[],
  maxLen = 180,
): string {
  const plain = rawText
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  if (plain.length <= maxLen) return plain;

  const lower = plain.toLowerCase();
  let matchIdx = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
    }
  }

  let start = 0;
  if (matchIdx > 40) {
    start = Math.max(0, matchIdx - 40);
  }
  let slice = plain.slice(start, start + maxLen);
  if (start > 0) {
    slice = `…${slice.slice(1)}`;
  }
  if (start + maxLen < plain.length) {
    slice = `${slice.slice(0, Math.max(0, maxLen - 1))}…`;
  }
  return slice;
}

function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // ignore if unsupported
    }
  }
}

function enforceSecureFileMode(filePath: string): void {
  if (process.platform === "win32") return;
  if (fs.existsSync(filePath)) {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore if file disappeared concurrently
    }
  }
}

function enforceDbFilePermissions(dbPath: string): void {
  enforceSecureFileMode(dbPath);
  enforceSecureFileMode(`${dbPath}-wal`);
  enforceSecureFileMode(`${dbPath}-shm`);
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function spillTextToBlob(
  blobsDir: string,
  text: string,
): {
  readonly spilled: boolean;
  readonly blobPath: string | null;
  readonly byteLen: number;
  readonly preview: string;
} {
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen <= BLOB_SPILL_THRESHOLD_BYTES) {
    return {
      spilled: false,
      blobPath: null,
      byteLen,
      preview: text,
    };
  }
  ensureSecureDir(blobsDir);
  const hash = createHash("sha256").update(text, "utf8").digest("hex");
  const blobPath = path.join(blobsDir, `${hash}.txt`);
  if (!fs.existsSync(blobPath)) {
    fs.writeFileSync(blobPath, text, { encoding: "utf8", mode: 0o600 });
  }
  enforceSecureFileMode(blobPath);
  return {
    spilled: true,
    blobPath,
    byteLen,
    preview: truncateUtf8(text, BLOB_PREVIEW_MAX_BYTES),
  };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapProviderSession(row: Record<string, unknown>): ProviderSession {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    providerId: String(row["provider_id"]),
    providerVersion:
      row["provider_version"] != null ? String(row["provider_version"]) : null,
    remoteSessionId:
      row["remote_session_id"] != null ? String(row["remote_session_id"]) : null,
    model: row["model"] != null ? String(row["model"]) : null,
    effort: row["effort"] != null ? String(row["effort"]) : null,
    configGeneration: Number(row["config_generation"]),
    connectionGeneration:
      row["connection_generation"] != null
        ? Number(row["connection_generation"])
        : null,
    grantEpoch: Number(row["grant_epoch"] ?? 0),
    capabilityProfile:
      row["capability_profile"] != null
        ? (String(row["capability_profile"]) as CapabilityProfile)
        : null,
    environmentKind: String(row["environment_kind"]) as ProviderSession["environmentKind"],
    cwd: String(row["cwd"]),
    environmentRevisionId:
      row["environment_revision_id"] != null
        ? String(row["environment_revision_id"])
        : null,
    status: String(row["status"]) as ProviderSessionStatus,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapTurn(row: Record<string, unknown>): ThreadTurn {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    providerSessionId:
      row["provider_session_id"] != null
        ? String(row["provider_session_id"])
        : null,
    turnSeq: Number(row["turn_seq"]),
    status: String(row["status"]) as TurnStatus,
    principalKind: String(row["principal_kind"]),
    triggerKind: String(row["trigger_kind"]),
    providerId: row["provider_id"] != null ? String(row["provider_id"]) : null,
    model: row["model"] != null ? String(row["model"]) : null,
    effort: row["effort"] != null ? String(row["effort"]) : null,
    errorCode: row["error_code"] != null ? String(row["error_code"]) : null,
    errorMessage:
      row["error_message"] != null ? String(row["error_message"]) : null,
    rateLimitResetAt:
      row["rate_limit_reset_at"] != null
        ? String(row["rate_limit_reset_at"])
        : null,
    startedAt: String(row["started_at"]),
    finishedAt: row["finished_at"] != null ? String(row["finished_at"]) : null,
  };
}

function safeLiveBlobId(messageId: string): string {
  const cleaned = messageId.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned || "msg";
}

function liveBlobPath(
  blobsDir: string,
  messageId: string,
  suffix = "",
): string {
  return path.join(blobsDir, `live-${safeLiveBlobId(messageId)}${suffix}.txt`);
}

function unlinkIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup race
  }
}

function spillLiveOrFinalText(
  blobsDir: string,
  messageId: string,
  text: string,
  finalized: boolean,
  suffix = "",
): {
  readonly spilled: boolean;
  readonly blobPath: string | null;
  readonly byteLen: number;
  readonly preview: string;
} {
  const tempPath = liveBlobPath(blobsDir, messageId, suffix);
  if (finalized) {
    const res = spillTextToBlob(blobsDir, text);
    unlinkIfExists(tempPath);
    return res;
  }
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen <= BLOB_SPILL_THRESHOLD_BYTES) {
    unlinkIfExists(tempPath);
    return {
      spilled: false,
      blobPath: null,
      byteLen,
      preview: text,
    };
  }
  ensureSecureDir(blobsDir);
  fs.writeFileSync(tempPath, text, { encoding: "utf8", mode: 0o600 });
  enforceSecureFileMode(tempPath);
  return {
    spilled: true,
    blobPath: tempPath,
    byteLen,
    preview: truncateUtf8(text, BLOB_PREVIEW_MAX_BYTES),
  };
}

function capBlocksForSpill(
  blocks: readonly MessageContentBlock[] | undefined,
  spilledText: boolean,
  spilledReasoning: boolean,
): readonly MessageContentBlock[] | undefined {
  if (!blocks || (!spilledText && !spilledReasoning)) return blocks;
  return blocks.map((b) => {
    if (b.kind === "answer" && spilledText) {
      return { ...b, text: truncateUtf8(b.text, BLOB_PREVIEW_MAX_BYTES) };
    }
    if (b.kind === "reasoning" && spilledReasoning) {
      return { ...b, text: truncateUtf8(b.text, BLOB_PREVIEW_MAX_BYTES) };
    }
    return b;
  });
}

function mapMessage(row: Record<string, unknown>): ThreadMessage {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    turnId: row["turn_id"] != null ? String(row["turn_id"]) : null,
    role: String(row["role"]) as MessageRole,
    content: safeJsonParse<ThreadMessageContent>(
      String(row["content_json"]),
      { text: "" },
    ),
    attachments: safeJsonParse<ThreadAttachment[]>(
      String(row["attachments_json"]),
      [],
    ),
    blobPath: row["blob_path"] != null ? String(row["blob_path"]) : null,
    seq: Number(row["seq"]),
    eventSeq: row["event_seq"] != null ? Number(row["event_seq"]) : null,
    finalized: Number(row["finalized"]) === 1,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapThreadEvent(row: Record<string, unknown>): ThreadEvent {
  return {
    threadId: String(row["thread_id"]),
    seq: Number(row["seq"]),
    eventId: String(row["event_id"]),
    turnId: row["turn_id"] != null ? String(row["turn_id"]) : null,
    providerSessionId:
      row["provider_session_id"] != null
        ? String(row["provider_session_id"])
        : null,
    kind: String(row["kind"]),
    payload: safeJsonParse<Record<string, unknown>>(
      String(row["payload_json"]),
      {},
    ),
    createdAt: String(row["created_at"]),
  } as unknown as ThreadEvent;
}

function reduceToolCallEvents(
  rows: ReadonlyArray<Record<string, unknown>>,
): ThreadToolCallRecord[] {
  const orderedKeys: string[] = [];
  const byKey = new Map<string, ThreadToolCallRecord>();
  for (const row of rows) {
    const ev = mapThreadEvent(row);
    if (ev.kind !== "tool_call") continue;
    const p = ev.payload;
    const key = `${ev.turnId ?? ""}::${p.toolCallId}`;
    const existing = byKey.get(key);
    if (!existing) {
      orderedKeys.push(key);
      byKey.set(key, {
        toolCallId: p.toolCallId,
        turnId: ev.turnId,
        providerSessionId: ev.providerSessionId,
        toolName: p.toolName,
        canonicalAction: p.canonicalAction ?? null,
        riskTier: p.riskTier ?? null,
        inputSummary: p.inputSummary ?? {},
        status: p.status,
        ...(p.output !== undefined ? { output: p.output } : {}),
        ...(p.outputBlobPath !== undefined
          ? { outputBlobPath: p.outputBlobPath }
          : {}),
        ...(p.outputByteLen !== undefined
          ? { outputByteLen: p.outputByteLen }
          : {}),
        ...(p.outputTruncated !== undefined
          ? { outputTruncated: p.outputTruncated }
          : {}),
        ...(p.error !== undefined ? { error: p.error } : {}),
        seq: ev.seq,
        createdAt: ev.createdAt,
        updatedAt: ev.createdAt,
      });
    } else {
      const merged: ThreadToolCallRecord = {
        ...existing,
        providerSessionId:
          ev.providerSessionId ?? existing.providerSessionId,
        toolName: p.toolName || existing.toolName,
        canonicalAction: p.canonicalAction ?? existing.canonicalAction,
        riskTier: p.riskTier ?? existing.riskTier,
        inputSummary:
          p.inputSummary && Object.keys(p.inputSummary).length > 0
            ? p.inputSummary
            : existing.inputSummary,
        status: p.status,
        ...(p.output !== undefined
          ? { output: p.output }
          : existing.output !== undefined
            ? { output: existing.output }
            : {}),
        ...(p.outputBlobPath !== undefined
          ? { outputBlobPath: p.outputBlobPath }
          : existing.outputBlobPath !== undefined
            ? { outputBlobPath: existing.outputBlobPath }
            : {}),
        ...(p.outputByteLen !== undefined
          ? { outputByteLen: p.outputByteLen }
          : existing.outputByteLen !== undefined
            ? { outputByteLen: existing.outputByteLen }
            : {}),
        ...(p.outputTruncated !== undefined
          ? { outputTruncated: p.outputTruncated }
          : existing.outputTruncated !== undefined
            ? { outputTruncated: existing.outputTruncated }
            : {}),
        ...(p.error !== undefined
          ? { error: p.error }
          : existing.error !== undefined
            ? { error: existing.error }
            : {}),
        seq: ev.seq,
        updatedAt: ev.createdAt,
      };
      byKey.set(key, merged);
    }
  }
  return orderedKeys.map((k) => byKey.get(k)!);
}

function mapInteraction(row: Record<string, unknown>): ThreadInteraction {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    turnId: row["turn_id"] != null ? String(row["turn_id"]) : null,
    kind: String(row["kind"]) as InteractionKind,
    status: String(row["status"]) as InteractionStatus,
    title: String(row["title"]),
    payload: safeJsonParse<Record<string, unknown>>(
      String(row["payload_json"]),
      {},
    ),
    resolution:
      row["resolution_json"] != null
        ? safeJsonParse<Record<string, unknown>>(
            String(row["resolution_json"]),
            {},
          )
        : null,
    createdAt: String(row["created_at"]),
    resolvedAt: row["resolved_at"] != null ? String(row["resolved_at"]) : null,
  };
}

function mapQueuedInput(row: Record<string, unknown>): QueuedInput {
  const parsedPolicy =
    row["execution_policy_json"] != null
      ? safeJsonParse<ExecutionPolicy | null>(
          String(row["execution_policy_json"]),
          null,
        )
      : null;
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    position: Number(row["position"]),
    text: String(row["text"]),
    attachments: safeJsonParse<ThreadAttachment[]>(
      String(row["attachments_json"]),
      [],
    ),
    modelOverride:
      row["model_override"] != null ? String(row["model_override"]) : null,
    providerId:
      row["provider_id"] != null ? String(row["provider_id"]) : null,
    effort: row["effort"] != null ? String(row["effort"]) : null,
    providerSpecified: Number(row["provider_specified"] ?? 0) === 1,
    modelSpecified: Number(row["model_specified"] ?? 0) === 1,
    effortSpecified: Number(row["effort_specified"] ?? 0) === 1,
    executionPolicy: parsedPolicy,
    originatingEnvironmentRevisionId:
      row["originating_environment_revision_id"] != null
        ? String(row["originating_environment_revision_id"])
        : null,
    triggerKind:
      row["trigger_kind"] != null ? String(row["trigger_kind"]) : null,
    sourceChildThreadId:
      row["source_child_thread_id"] != null
        ? String(row["source_child_thread_id"])
        : null,
    status: String(row["status"]) as QueuedInputStatus,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapToolExecution(row: Record<string, unknown>): ToolExecution {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    turnId: String(row["turn_id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    canonicalAction: String(row["canonical_action"]),
    viaTool: String(row["via_tool"]),
    riskTier: String(row["risk_tier"]),
    retryKey: String(row["retry_key"]),
    argsHash: row["args_hash"] != null ? String(row["args_hash"]) : null,
    inputSummary: safeJsonParse<Record<string, unknown>>(
      String(row["input_summary_json"]),
      {},
    ),
    status: String(row["status"]) as ToolExecutionStatus,
    receipt:
      row["receipt_json"] != null
        ? safeJsonParse<Record<string, unknown>>(String(row["receipt_json"]), {})
        : null,
    errorMessage:
      row["error_message"] != null ? String(row["error_message"]) : null,
    actorKind: row["actor_kind"] === "agent" ? "agent" : "user",
    agentId: row["agent_id"] != null ? String(row["agent_id"]) : null,
    runId: row["run_id"] != null ? String(row["run_id"]) : null,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapThreadWorkspaceBinding(
  row: Record<string, unknown>,
): ThreadWorkspaceBinding {
  return {
    threadId: String(row["thread_id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    alias: String(row["alias"]),
    installationId: String(row["installation_id"]),
    memberId: String(row["member_id"]),
    connectionGeneration: Number(row["connection_generation"]),
    attachedAt: String(row["attached_at"]),
    detachedAt: row["detached_at"] != null ? String(row["detached_at"]) : null,
  };
}

function normalizeThreadRecordLinkRole(raw: unknown): ThreadRecordLinkRole {
  if (raw === "primary" || raw === "linked" || raw === "referenced") {
    return raw;
  }
  return "referenced";
}

function mapThreadRecord(row: Record<string, unknown>): ThreadRecord {
  return {
    threadId: String(row["thread_id"]),
    workspaceId: String(row["workspace_id"]),
    module: String(row["module"]),
    entity: String(row["entity"]),
    recordId: String(row["record_id"]),
    label: String(row["label"]),
    linkRole: normalizeThreadRecordLinkRole(row["link_role"]),
    createdAt: String(row["created_at"]),
  };
}

function normalizeRepoRootRole(raw: unknown): RepoRootRole {
  if (
    raw === "primary" ||
    raw === "writable" ||
    raw === "nested" ||
    raw === "reference"
  ) {
    return raw;
  }
  throw new Error(
    `Invalid persisted thread_environment_roots role '${String(raw)}'`,
  );
}

function normalizeRepoRootAccess(raw: unknown): RepoRootAccess {
  if (raw === "ro" || raw === "rw") {
    return raw;
  }
  throw new Error(
    `Invalid persisted thread_environment_roots access '${String(raw)}'`,
  );
}

const ROOT_ROLE_ORDER_SQL =
  "ORDER BY CASE role WHEN 'primary' THEN 0 WHEN 'writable' THEN 1 WHEN 'nested' THEN 2 ELSE 3 END, id ASC";

function mapThreadEnvironmentRoot(
  row: Record<string, unknown>,
): ThreadEnvironmentRoot {
  return {
    id: String(row["id"]),
    revisionId: String(row["revision_id"]),
    threadId: String(row["thread_id"]),
    repositoryId:
      row["repository_id"] != null ? String(row["repository_id"]) : null,
    checkoutId:
      row["checkout_id"] != null ? String(row["checkout_id"]) : null,
    role: normalizeRepoRootRole(row["role"]),
    access: normalizeRepoRootAccess(row["access"]),
    resolvedRootPath: String(row["resolved_root_path"]),
    repoRootPath:
      row["repo_root_path"] != null ? String(row["repo_root_path"]) : null,
    worktreePath:
      row["worktree_path"] != null ? String(row["worktree_path"]) : null,
    worktreeBranch:
      row["worktree_branch"] != null ? String(row["worktree_branch"]) : null,
    baseRef: row["base_ref"] != null ? String(row["base_ref"]) : null,
    managedWorktree: Number(row["managed_worktree"] ?? 0) === 1,
    worktreeRemovedAt:
      row["worktree_removed_at"] != null
        ? String(row["worktree_removed_at"])
        : null,
    parentRootRepositoryId:
      row["parent_root_repository_id"] != null
        ? String(row["parent_root_repository_id"])
        : null,
    worktreeBundleMemberId:
      row["worktree_bundle_member_id"] != null
        ? String(row["worktree_bundle_member_id"])
        : null,
  };
}

function mapThreadEnvironmentRevision(
  revRow: Record<string, unknown>,
  rootRows: readonly Record<string, unknown>[],
): ThreadEnvironmentRevision {
  return {
    id: String(revRow["id"]),
    threadId: String(revRow["thread_id"]),
    revisionNumber: Number(revRow["revision_number"]),
    environmentId:
      revRow["environment_id"] != null ? String(revRow["environment_id"]) : null,
    environmentKind: normalizeEnvironmentKind(revRow["environment_kind"]),
    capabilityProfile: String(
      revRow["capability_profile"],
    ) as CapabilityProfile,
    localApprovalMode: normalizeLocalApprovalMode(
      revRow["local_approval_mode"],
    ),
    primaryRepositoryId:
      revRow["primary_repository_id"] != null
        ? String(revRow["primary_repository_id"])
        : null,
    worktreeBundleId:
      revRow["worktree_bundle_id"] != null
        ? String(revRow["worktree_bundle_id"])
        : null,
    selection: parseDraftEnvironmentSelection(revRow["selection_json"]),
    roots: rootRows.map(mapThreadEnvironmentRoot),
    createdAt: String(revRow["created_at"]),
  };
}

function normalizeEnvironmentRuntimeKind(raw: unknown): EnvironmentRuntimeKind {
  if (raw === "git-worktree" || raw === "local-folder" || raw === "scratch") {
    return raw;
  }
  return "scratch";
}

function mapWorkspaceEnvironment(
  row: Record<string, unknown>,
): WorkspaceEnvironment {
  const refRaw = safeJsonParse<unknown>(
    row["reference_repository_ids_json"] != null
      ? String(row["reference_repository_ids_json"])
      : "[]",
    [],
  );
  const referenceRepositoryIds = Array.isArray(refRaw)
    ? refRaw.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  const primaryRepositoryId =
    row["primary_repository_id"] != null
      ? String(row["primary_repository_id"])
      : null;
  const writableRaw = safeJsonParse<unknown>(
    row["writable_repository_ids_json"] != null
      ? String(row["writable_repository_ids_json"])
      : "[]",
    [],
  );
  const parsedWritable = Array.isArray(writableRaw)
    ? Array.from(
        new Set(
          writableRaw.filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          ),
        ),
      )
    : [];
  const writableRepositoryIds =
    parsedWritable.length > 0
      ? parsedWritable
      : primaryRepositoryId
        ? [primaryRepositoryId]
        : [];
  const rawDefault = row["default_local_approval_mode"];
  const defaultLocalApprovalMode: "standard" | "accept-edits" =
    rawDefault === "accept-edits" ? "accept-edits" : "standard";
  const maxLocalApprovalMode = normalizeLocalApprovalMode(
    row["max_local_approval_mode"],
  );
  const authorityRaw =
    row["workspace_authority_json"] != null
      ? safeJsonParse<WorkspaceAuthorityPolicy | null>(
          String(row["workspace_authority_json"]),
          null,
        )
      : null;
  return {
    id: String(row["id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"] ?? ""),
    source: "custom",
    name: String(row["name"]),
    description:
      row["description"] != null ? String(row["description"]) : null,
    runtimeKind: normalizeEnvironmentRuntimeKind(row["runtime_kind"]),
    primaryRepositoryId,
    writableRepositoryIds,
    referenceRepositoryIds,
    defaultLocalApprovalMode,
    maxLocalApprovalMode,
    ...(authorityRaw ? { workspaceAuthorityOverride: authorityRaw } : {}),
    archivedAt: row["archived_at"] != null ? String(row["archived_at"]) : null,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapProjectDefaultEnvironment(
  row: Record<string, unknown>,
): ProjectDefaultEnvironment {
  return {
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"] ?? ""),
    projectRecordId: String(row["project_record_id"]),
    environmentId: String(row["environment_id"]),
    consentedAuthorityFingerprint:
      row["consented_authority_fingerprint"] != null
        ? String(row["consented_authority_fingerprint"])
        : null,
    updatedAt: String(row["updated_at"]),
  };
}

function mapProjectDefaultDismissal(
  row: Record<string, unknown>,
): ProjectDefaultDismissal {
  return {
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"] ?? ""),
    projectRecordId: String(row["project_record_id"]),
    dismissedAt: String(row["dismissed_at"]),
  };
}

function parseDraftLinkedRecords(raw: unknown): DraftLinkedRecord[] | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!Array.isArray(parsed)) {
    return null;
  }
  const out: DraftLinkedRecord[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const module = typeof obj["module"] === "string" ? obj["module"].trim() : "";
    const entity = typeof obj["entity"] === "string" ? obj["entity"].trim() : "";
    const recordId =
      typeof obj["recordId"] === "string" ? obj["recordId"].trim() : "";
    const label = typeof obj["label"] === "string" ? obj["label"].trim() : "";
    const linkRole =
      obj["linkRole"] === "primary"
        ? "primary"
        : obj["linkRole"] === "linked"
          ? "linked"
          : null;
    if (module && entity && recordId && label && linkRole) {
      out.push({ module, entity, recordId, label, linkRole });
    }
  }
  return out;
}

function serializeDraftLinkedRecords(
  records: readonly DraftLinkedRecord[] | null | undefined,
): string | null {
  if (!records) return null;
  return JSON.stringify(
    records.map((r) => ({
      module: r.module,
      entity: r.entity,
      recordId: r.recordId,
      label: r.label,
      linkRole: r.linkRole,
    })),
  );
}

function mapViewState(
  threadId: string,
  row: Record<string, unknown> | undefined,
): ThreadViewState {
  if (!row) {
    return {
      threadId,
      draftText: "",
      lastReadSeq: 0,
      scrollOffset: 0,
      contextRailOpen: false,
      updatedAt: nowIso(),
    };
  }
  return {
    threadId: String(row["thread_id"]),
    draftText: String(row["draft_text"]),
    lastReadSeq: Number(row["last_read_seq"]),
    scrollOffset: Number(row["scroll_offset"]),
    contextRailOpen: Number(row["context_rail_open"]) === 1,
    updatedAt: String(row["updated_at"]),
  };
}

function mapConnection(row: Record<string, unknown>): WorkspaceConnection {
  return {
    id: String(row["id"]),
    kind: String(row["kind"]) as WorkspaceConnection["kind"],
    name: String(row["name"]),
    baseUrl: String(row["base_url"]),
    installationId: String(row["installation_id"]),
    memberId: String(row["member_id"]),
    memberRole: String(row["member_role"]) as WorkspaceConnection["memberRole"],
    generation: Number(row["generation"]),
    status: String(row["status"]) as WorkspaceConnection["status"],
    updatedAt: String(row["updated_at"]),
  };
}

function normalizeEnvironmentKind(raw: unknown): EnvironmentKind {
  if (raw === "granted-folder" || raw === "git-worktree") {
    return raw;
  }
  return "workspace-only";
}

interface ThreadEnvironmentRootInput {
  readonly id?: string;
  readonly repositoryId?: string | null;
  readonly checkoutId?: string | null;
  readonly role: RepoRootRole;
  readonly access: RepoRootAccess;
  readonly resolvedRootPath: string;
  readonly repoRootPath?: string | null;
  readonly worktreePath?: string | null;
  readonly worktreeBranch?: string | null;
  readonly baseRef?: string | null;
  readonly managedWorktree?: boolean;
  readonly worktreeRemovedAt?: string | null;
  readonly parentRootRepositoryId?: string | null;
  readonly worktreeBundleMemberId?: string | null;
}

function normalizeLocalApprovalMode(raw: unknown): LocalApprovalMode {
  if (raw === "accept-edits" || raw === "full-access") {
    return raw;
  }
  return "standard";
}

function clampDefaultApprovalMode(
  environmentKind: EnvironmentKind,
  autoAcceptEditsOptIn: boolean,
  requested?: LocalApprovalMode | null,
): "standard" | "accept-edits" {
  if (environmentKind === "workspace-only") {
    return "standard";
  }
  if (autoAcceptEditsOptIn && requested === "accept-edits") {
    return "accept-edits";
  }
  return "standard";
}

function parseDraftEnvironmentSelection(
  raw: unknown,
): DraftEnvironmentSelection | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const mode = obj["mode"] === "repos" ? "repos" : obj["mode"] === "workspace" ? "workspace" : null;
  if (!mode) {
    return null;
  }
  const environmentId =
    typeof obj["environmentId"] === "string" && obj["environmentId"].trim()
      ? obj["environmentId"].trim()
      : obj["environmentId"] === null
        ? null
        : undefined;
  const primaryRepositoryId =
    typeof obj["primaryRepositoryId"] === "string"
      ? obj["primaryRepositoryId"]
      : null;
  const hasWritableField = Array.isArray(obj["writableRepositoryIds"]);
  const rawWritable = hasWritableField
    ? (obj["writableRepositoryIds"] as unknown[])
    : null;
  const writableRepositoryIds = rawWritable
    ? Array.from(
        new Set(
          rawWritable.filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          ),
        ),
      )
    : undefined;
  const worktree = Boolean(obj["worktree"]);
  const branchName =
    typeof obj["branchName"] === "string"
      ? obj["branchName"]
      : obj["branchName"] === null
        ? null
        : undefined;
  const baseRef =
    typeof obj["baseRef"] === "string"
      ? obj["baseRef"]
      : obj["baseRef"] === null
        ? null
        : undefined;
  let baseRefsByRepositoryId: Record<string, string> | undefined;
  if (
    obj["baseRefsByRepositoryId"] &&
    typeof obj["baseRefsByRepositoryId"] === "object" &&
    !Array.isArray(obj["baseRefsByRepositoryId"])
  ) {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(
      obj["baseRefsByRepositoryId"] as Record<string, unknown>,
    )) {
      if (k.trim() && typeof v === "string" && v.trim()) {
        cleaned[k.trim()] = v.trim();
      }
    }
    if (Object.keys(cleaned).length > 0) {
      baseRefsByRepositoryId = cleaned;
    }
  }
  const rawRefs = Array.isArray(obj["referenceRepositoryIds"])
    ? obj["referenceRepositoryIds"]
    : [];
  const referenceRepositoryIds = rawRefs.filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return {
    mode,
    ...(environmentId !== undefined ? { environmentId } : {}),
    primaryRepositoryId,
    ...(writableRepositoryIds !== undefined ? { writableRepositoryIds } : {}),
    worktree,
    ...(branchName !== undefined ? { branchName } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(baseRefsByRepositoryId !== undefined ? { baseRefsByRepositoryId } : {}),
    referenceRepositoryIds,
  };
}

function serializeDraftEnvironmentSelection(
  selection: DraftEnvironmentSelection | null | undefined,
): string | null {
  if (!selection) return null;
  return JSON.stringify({
    mode: selection.mode,
    ...(selection.environmentId !== undefined
      ? { environmentId: selection.environmentId }
      : {}),
    primaryRepositoryId: selection.primaryRepositoryId ?? null,
    ...(selection.writableRepositoryIds !== undefined
      ? { writableRepositoryIds: [...selection.writableRepositoryIds] }
      : {}),
    worktree: Boolean(selection.worktree),
    ...(selection.branchName !== undefined
      ? { branchName: selection.branchName }
      : {}),
    ...(selection.baseRef !== undefined ? { baseRef: selection.baseRef } : {}),
    ...(selection.baseRefsByRepositoryId !== undefined &&
    Object.keys(selection.baseRefsByRepositoryId).length > 0
      ? { baseRefsByRepositoryId: { ...selection.baseRefsByRepositoryId } }
      : {}),
    referenceRepositoryIds: [...(selection.referenceRepositoryIds ?? [])],
  });
}

function mapWorkspaceRepository(
  row: Record<string, unknown>,
): WorkspaceRepository {
  return {
    id: String(row["id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    kind: (row["kind"] === "folder" ? "folder" : "git") as RepositoryKind,
    name: String(row["name"]),
    shortTag: String(row["short_tag"]),
    normalizedRemoteUrl:
      row["normalized_remote_url"] != null
        ? String(row["normalized_remote_url"])
        : null,
    scmHost: row["scm_host"] != null ? String(row["scm_host"]) : null,
    externalRepoFullName:
      row["external_repo_full_name"] != null
        ? String(row["external_repo_full_name"])
        : null,
    externalRepoId:
      row["external_repo_id"] != null
        ? String(row["external_repo_id"])
        : null,
    archivedAt: row["archived_at"] != null ? String(row["archived_at"]) : null,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function normalizeCheckoutValidationState(
  raw: unknown,
): LocalCheckoutValidationState {
  if (
    raw === "missing" ||
    raw === "grant_revoked" ||
    raw === "remote_mismatch"
  ) {
    return raw;
  }
  return "valid";
}

function mapLocalRepositoryCheckout(
  row: Record<string, unknown>,
): LocalRepositoryCheckout {
  return {
    id: String(row["id"]),
    repositoryId: String(row["repository_id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"]),
    canonicalPath: String(row["canonical_path"]),
    grantRef: String(row["grant_ref"]),
    isPrimaryCheckout: Number(row["is_primary_checkout"]) === 1,
    validationState: normalizeCheckoutValidationState(row["validation_state"]),
    detectedRemoteUrl:
      row["detected_remote_url"] != null
        ? String(row["detected_remote_url"])
        : null,
    currentBranch:
      row["current_branch"] != null ? String(row["current_branch"]) : null,
    headSha: row["head_sha"] != null ? String(row["head_sha"]) : null,
    dirtyFileCount: Number(row["dirty_file_count"] ?? 0),
    activeWorktreeCount: Number(row["active_worktree_count"] ?? 0),
    lastInspectedAt:
      row["last_inspected_at"] != null
        ? String(row["last_inspected_at"])
        : null,
    autoDiscovered: Number(row["auto_discovered"] ?? 0) === 1,
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapManagedWorktreeMember(
  row: Record<string, unknown>,
): ManagedWorktreeMember {
  const rawStatus = String(row["status"]);
  const status: ManagedWorktreeMemberStatus =
    rawStatus === "created" || rawStatus === "removed" || rawStatus === "failed"
      ? rawStatus
      : "pending";
  return {
    id: String(row["id"]),
    bundleId: String(row["bundle_id"]),
    repositoryId:
      row["repository_id"] != null ? String(row["repository_id"]) : null,
    checkoutId:
      row["checkout_id"] != null ? String(row["checkout_id"]) : null,
    memberDirName: String(row["member_dir_name"]),
    repoRootPath: String(row["repo_root_path"]),
    worktreePath: String(row["worktree_path"]),
    branchName: row["branch_name"] != null ? String(row["branch_name"]) : null,
    branchCreatedByBundle: Number(row["branch_created_by_bundle"] ?? 0) === 1,
    baseCommitSha:
      row["base_commit_sha"] != null ? String(row["base_commit_sha"]) : null,
    baseRef: row["base_ref"] != null ? String(row["base_ref"]) : null,
    status,
    createdAt: String(row["created_at"]),
    removedAt: row["removed_at"] != null ? String(row["removed_at"]) : null,
  };
}

function mapManagedWorktreeBundle(
  row: Record<string, unknown>,
  memberRows: readonly Record<string, unknown>[],
): ManagedWorktreeBundle {
  const rawStatus = String(row["status"]);
  const status: ManagedWorktreeBundleStatus =
    rawStatus === "active" ||
    rawStatus === "removing" ||
    rawStatus === "removed" ||
    rawStatus === "failed"
      ? rawStatus
      : "provisioning";
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"] ?? ""),
    bundleDir: String(row["bundle_dir"]),
    status,
    createdAt: String(row["created_at"]),
    removedAt: row["removed_at"] != null ? String(row["removed_at"]) : null,
    lastError: row["last_error"] != null ? String(row["last_error"]) : null,
    members: memberRows.map(mapManagedWorktreeMember),
  };
}

function mapParentFolderExclusion(
  row: Record<string, unknown>,
): ParentFolderExclusion {
  return {
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"] ?? ""),
    parentCanonicalPath: String(row["parent_canonical_path"]),
    childCanonicalPath: String(row["child_canonical_path"]),
    excludedAt: String(row["excluded_at"]),
  };
}

function normalizeResolutionState(raw: unknown): ThreadResolutionState {
  if (raw === "resolved" || raw === "reopened" || raw === "open") {
    return raw;
  }
  return "open";
}

function parseChildOutcomeSummary(
  raw: unknown,
  fallbackResolutionState: ThreadResolutionState,
): ChildOutcomeSummary | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val)
      ? val.filter((item): item is string => typeof item === "string")
      : [];
  return {
    resolutionState:
      obj["resolutionState"] !== undefined
        ? normalizeResolutionState(obj["resolutionState"])
        : fallbackResolutionState,
    summary: typeof obj["summary"] === "string" ? obj["summary"] : "",
    artifacts: toStringList(obj["artifacts"]),
    decisions: toStringList(obj["decisions"]),
    blockers: toStringList(obj["blockers"]),
    nextActions: toStringList(obj["nextActions"]),
    updatedAt:
      typeof obj["updatedAt"] === "string" && obj["updatedAt"].trim()
        ? obj["updatedAt"]
        : nowIso(),
  };
}

function normalizeDelegationBatchStatus(
  raw: unknown,
): DelegationBatch["status"] {
  if (
    raw === "confirmed" ||
    raw === "launching" ||
    raw === "partial" ||
    raw === "completed" ||
    raw === "failed"
  ) {
    return raw;
  }
  return "failed";
}

function mapDelegationBatch(row: Record<string, unknown>): DelegationBatch {
  const specs = safeJsonParse<SpawnChildThreadSpec[]>(
    String(row["child_specs_json"]),
    [],
  );
  const childThreadIds = safeJsonParse<string[]>(
    String(row["child_thread_ids_json"]),
    [],
  );
  const perChildStatus =
    row["per_child_status_json"] != null
      ? safeJsonParse<Record<string, DelegationBatchChildStatus>>(
          String(row["per_child_status_json"]),
          {},
        )
      : {};
  return {
    id: String(row["id"]),
    parentThreadId: String(row["parent_thread_id"]),
    workspaceConnectionId: String(row["workspace_connection_id"]),
    idempotencyKey: String(row["idempotency_key"]),
    status: normalizeDelegationBatchStatus(row["status"]),
    maxConcurrency: Number(row["max_concurrency"] ?? 2),
    specsHash: row["specs_hash"] != null ? String(row["specs_hash"]) : null,
    childSpecs: Array.isArray(specs) ? specs : [],
    childThreadIds: Array.isArray(childThreadIds)
      ? childThreadIds.filter((id): id is string => typeof id === "string")
      : [],
    perChildStatus:
      perChildStatus && typeof perChildStatus === "object" ? perChildStatus : {},
    createdAt: String(row["created_at"]),
    updatedAt: String(row["updated_at"]),
  };
}

function mapComposeDraft(row: Record<string, unknown>): ComposeDraftState {
  const envKind = normalizeEnvironmentKind(row["environment_kind"]);
  const rawMode = normalizeLocalApprovalMode(row["local_approval_mode"]);
  const environmentSelection = parseDraftEnvironmentSelection(
    row["environment_selection_json"],
  );
  const linkedRecords = parseDraftLinkedRecords(row["linked_records_json"]);
  const fromProjectDefault = Number(row["from_project_default"] ?? 0) === 1;
  return {
    workspaceConnectionId: String(row["workspace_connection_id"]),
    draftId: String(row["draft_id"]),
    text: String(row["text"]),
    attachments: safeJsonParse<ThreadAttachment[]>(
      String(row["attachments_json"]),
      [],
    ),
    providerId: row["provider_id"] != null ? String(row["provider_id"]) : null,
    model: row["model"] != null ? String(row["model"]) : null,
    effort: row["effort"] != null ? String(row["effort"]) : null,
    environmentKind: envKind,
    folderPath: row["folder_path"] != null ? String(row["folder_path"]) : null,
    useWorktree: Number(row["use_worktree"]) === 1,
    localApprovalMode: envKind === "workspace-only" ? "standard" : rawMode,
    environmentSelection,
    linkedRecords,
    fromProjectDefault,
    updatedAt: String(row["updated_at"]),
  };
}

function mapComposerDefaults(
  row: Record<string, unknown>,
): RememberedComposerDefaults {
  const envKind = normalizeEnvironmentKind(row["environment_kind"]);
  const rawMode = normalizeLocalApprovalMode(row["local_approval_mode"]);
  const autoAcceptEditsOptIn =
    envKind !== "workspace-only" &&
    Number(row["auto_accept_edits_opt_in"]) === 1;
  const environmentSelection = parseDraftEnvironmentSelection(
    row["environment_selection_json"],
  );
  return {
    workspaceConnectionId: String(row["workspace_connection_id"]),
    memberId: String(row["member_id"]),
    connectionGeneration: Number(row["connection_generation"]),
    providerId: row["provider_id"] != null ? String(row["provider_id"]) : null,
    model: row["model"] != null ? String(row["model"]) : null,
    effort: row["effort"] != null ? String(row["effort"]) : null,
    environmentKind: envKind,
    folderPath: row["folder_path"] != null ? String(row["folder_path"]) : null,
    preferWorktree: Number(row["prefer_worktree"]) === 1,
    localApprovalMode: clampDefaultApprovalMode(
      envKind,
      autoAcceptEditsOptIn,
      rawMode,
    ),
    autoAcceptEditsOptIn,
    environmentSelection,
    updatedAt: String(row["updated_at"]),
  };
}

class SqliteWorkerEngine {
  readonly #dbPath: string;
  readonly #blobsDir: string;
  readonly #db: DatabaseSync;

  constructor(dbPath: string, blobsDir: string) {
    this.#dbPath = dbPath;
    this.#blobsDir = blobsDir;

    ensureSecureDir(path.dirname(dbPath));
    ensureSecureDir(blobsDir);

    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
    `);
    this.#applyMigrations();
    enforceDbFilePermissions(this.#dbPath);
  }

  #applyMigrations(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = this.#db
      .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => Number(r.version)));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.#withTx(() => {
        if (migration.version === 10) {
          const turnCols = this.#db
            .prepare("PRAGMA table_info('turns')")
            .all() as Array<{ name: string }>;
          const existingCols = new Set(turnCols.map((c) => String(c.name)));
          if (!existingCols.has("provider_id")) {
            this.#db.exec("ALTER TABLE turns ADD COLUMN provider_id TEXT");
          }
          if (!existingCols.has("model")) {
            this.#db.exec("ALTER TABLE turns ADD COLUMN model TEXT");
          }
          if (!existingCols.has("effort")) {
            this.#db.exec("ALTER TABLE turns ADD COLUMN effort TEXT");
          }
        } else if (migration.version === 11) {
          const qiCols = this.#db
            .prepare("PRAGMA table_info('queued_inputs')")
            .all() as Array<{ name: string }>;
          const existingCols = new Set(qiCols.map((c) => String(c.name)));
          const addedProviderSpec = !existingCols.has("provider_specified");
          const addedModelSpec = !existingCols.has("model_specified");
          const addedEffortSpec = !existingCols.has("effort_specified");
          if (addedProviderSpec) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN provider_specified INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (addedModelSpec) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN model_specified INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (addedEffortSpec) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN effort_specified INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (addedProviderSpec) {
            this.#db.exec(
              "UPDATE queued_inputs SET provider_specified = CASE WHEN provider_id IS NOT NULL THEN 1 ELSE 0 END",
            );
          }
          if (addedModelSpec) {
            this.#db.exec(
              "UPDATE queued_inputs SET model_specified = CASE WHEN model_override IS NOT NULL THEN 1 ELSE 0 END",
            );
          }
          if (addedEffortSpec) {
            this.#db.exec(
              "UPDATE queued_inputs SET effort_specified = CASE WHEN effort IS NOT NULL THEN 1 ELSE 0 END",
            );
          }
        } else if (migration.version === 12) {
          this.#db.exec(migration.sql);
          const draftCols = this.#db
            .prepare("PRAGMA table_info('compose_drafts')")
            .all() as Array<{ name: string }>;
          const existingDraftCols = new Set(
            draftCols.map((c) => String(c.name)),
          );
          if (!existingDraftCols.has("environment_selection_json")) {
            this.#db.exec(
              "ALTER TABLE compose_drafts ADD COLUMN environment_selection_json TEXT",
            );
          }

          const defaultCols = this.#db
            .prepare("PRAGMA table_info('workspace_composer_defaults')")
            .all() as Array<{ name: string }>;
          const existingDefaultCols = new Set(
            defaultCols.map((c) => String(c.name)),
          );
          if (!existingDefaultCols.has("environment_selection_json")) {
            this.#db.exec(
              "ALTER TABLE workspace_composer_defaults ADD COLUMN environment_selection_json TEXT",
            );
          }
        } else if (migration.version === 13) {
          this.#db.exec(migration.sql);

          const threadCols = this.#db
            .prepare("PRAGMA table_info('threads')")
            .all() as Array<{ name: string }>;
          const existingThreadCols = new Set(
            threadCols.map((c) => String(c.name)),
          );
          if (!existingThreadCols.has("parent_thread_id")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL",
            );
          }
          if (!existingThreadCols.has("active_environment_revision_id")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN active_environment_revision_id TEXT",
            );
          }
          if (!existingThreadCols.has("primary_repository_id")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN primary_repository_id TEXT",
            );
          }
          this.#db.exec(
            "CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id) WHERE parent_thread_id IS NOT NULL",
          );

          const sessionCols = this.#db
            .prepare("PRAGMA table_info('provider_sessions')")
            .all() as Array<{ name: string }>;
          const existingSessionCols = new Set(
            sessionCols.map((c) => String(c.name)),
          );
          if (!existingSessionCols.has("environment_revision_id")) {
            this.#db.exec(
              "ALTER TABLE provider_sessions ADD COLUMN environment_revision_id TEXT",
            );
          }

          const recordCols = this.#db
            .prepare("PRAGMA table_info('thread_records')")
            .all() as Array<{ name: string }>;
          const existingRecordCols = new Set(
            recordCols.map((c) => String(c.name)),
          );
          if (!existingRecordCols.has("link_role")) {
            this.#db.exec(
              "ALTER TABLE thread_records ADD COLUMN link_role TEXT NOT NULL DEFAULT 'referenced' CHECK(link_role IN ('primary','linked','referenced'))",
            );
          }

          // Mandatory forward-only backfill for pre-v13 threads & matching provider sessions:
          this.#db.exec(`
            INSERT OR IGNORE INTO thread_environment_revisions (
              id, thread_id, revision_number, environment_kind, capability_profile,
              local_approval_mode, primary_repository_id, created_at
            )
            SELECT
              'rev_' || id || '_1',
              id,
              1,
              environment_kind,
              COALESCE(json_extract(execution_policy_json, '$.capabilityProfile'), 'business'),
              COALESCE(json_extract(execution_policy_json, '$.localApprovalMode'), 'standard'),
              NULL,
              created_at
            FROM threads
            WHERE active_environment_revision_id IS NULL;

            UPDATE threads
            SET active_environment_revision_id = 'rev_' || id || '_1'
            WHERE active_environment_revision_id IS NULL;

            INSERT OR IGNORE INTO thread_environment_roots (
              id, revision_id, thread_id, repository_id, checkout_id, role, access,
              resolved_root_path, repo_root_path, worktree_path, worktree_branch, base_ref,
              managed_worktree, worktree_removed_at
            )
            SELECT
              'root_' || id || '_1',
              'rev_' || id || '_1',
              id,
              NULL,
              NULL,
              'primary',
              'rw',
              COALESCE(json_extract(environment_config_json, '$.cwd'), ''),
              json_extract(environment_config_json, '$.repoDir'),
              CASE WHEN environment_kind = 'git-worktree' THEN json_extract(environment_config_json, '$.cwd') ELSE NULL END,
              json_extract(environment_config_json, '$.branchName'),
              json_extract(environment_config_json, '$.baseRef'),
              COALESCE(json_extract(environment_config_json, '$.managedWorktree'), 0),
              json_extract(environment_config_json, '$.worktreeRemovedAt')
            FROM threads
            WHERE environment_kind IN ('granted-folder', 'git-worktree')
              AND COALESCE(json_extract(environment_config_json, '$.cwd'), '') != '';

            UPDATE provider_sessions
            SET environment_revision_id = 'rev_' || thread_id || '_1'
            WHERE environment_revision_id IS NULL
              AND EXISTS (
                SELECT 1 FROM threads t
                WHERE t.id = provider_sessions.thread_id
                  AND t.environment_kind = provider_sessions.environment_kind
                  AND COALESCE(json_extract(t.execution_policy_json, '$.capabilityProfile'), 'business') = COALESCE(provider_sessions.capability_profile, 'business')
                  AND (
                    t.environment_kind = 'workspace-only'
                    OR COALESCE(json_extract(t.environment_config_json, '$.cwd'), '') = provider_sessions.cwd
                  )
              );
          `);
        } else if (migration.version === 14) {
          this.#db.exec(migration.sql);
          const threadCols = this.#db
            .prepare("PRAGMA table_info('threads')")
            .all() as Array<{ name: string }>;
          const existingThreadCols = new Set(
            threadCols.map((c) => String(c.name)),
          );
          if (!existingThreadCols.has("is_lead")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN is_lead INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (!existingThreadCols.has("resolution_state")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN resolution_state TEXT NOT NULL DEFAULT 'open' CHECK(resolution_state IN ('open','resolved','reopened'))",
            );
          }
          if (!existingThreadCols.has("child_outcome_json")) {
            this.#db.exec(
              "ALTER TABLE threads ADD COLUMN child_outcome_json TEXT",
            );
          }
        } else if (migration.version === 15) {
          this.#db.exec(migration.sql);

          const sessionCols = this.#db
            .prepare("PRAGMA table_info('provider_sessions')")
            .all() as Array<{ name: string }>;
          const existingSessionCols = new Set(
            sessionCols.map((c) => String(c.name)),
          );
          if (!existingSessionCols.has("connection_generation")) {
            this.#db.exec(
              "ALTER TABLE provider_sessions ADD COLUMN connection_generation INTEGER",
            );
          }
          if (!existingSessionCols.has("grant_epoch")) {
            this.#db.exec(
              "ALTER TABLE provider_sessions ADD COLUMN grant_epoch INTEGER NOT NULL DEFAULT 0",
            );
          }

          const qiCols = this.#db
            .prepare("PRAGMA table_info('queued_inputs')")
            .all() as Array<{ name: string }>;
          const existingQiCols = new Set(qiCols.map((c) => String(c.name)));
          if (!existingQiCols.has("originating_environment_revision_id")) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN originating_environment_revision_id TEXT",
            );
          }

          const batchCols = this.#db
            .prepare("PRAGMA table_info('delegation_batches')")
            .all() as Array<{ name: string }>;
          const existingBatchCols = new Set(
            batchCols.map((c) => String(c.name)),
          );
          if (!existingBatchCols.has("specs_hash")) {
            this.#db.exec(
              "ALTER TABLE delegation_batches ADD COLUMN specs_hash TEXT",
            );
          }
          if (!existingBatchCols.has("per_child_status_json")) {
            this.#db.exec(
              "ALTER TABLE delegation_batches ADD COLUMN per_child_status_json TEXT NOT NULL DEFAULT '{}'",
            );
          }

          // Fix pre-v15 primary roots that had folder-read incorrectly stored as access='rw'
          this.#db.exec(`
            UPDATE thread_environment_roots
            SET access = 'ro'
            WHERE role = 'primary'
              AND access = 'rw'
              AND EXISTS (
                SELECT 1 FROM thread_environment_revisions r
                WHERE r.id = thread_environment_roots.revision_id
                  AND r.capability_profile = 'folder-read'
              );
          `);
        } else if (migration.version === 16) {
          this.#db.exec(migration.sql);
          const checkoutCols = this.#db
            .prepare("PRAGMA table_info('local_repository_checkouts')")
            .all() as Array<{ name: string }>;
          const existingCheckoutCols = new Set(
            checkoutCols.map((c) => String(c.name)),
          );
          if (!existingCheckoutCols.has("deleted_at")) {
            this.#db.exec(
              "ALTER TABLE local_repository_checkouts ADD COLUMN deleted_at TEXT",
            );
          }
          this.#db.exec(`
            DROP INDEX IF EXISTS idx_local_checkouts_path;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_local_checkouts_path
              ON local_repository_checkouts(workspace_connection_id, member_id, canonical_path)
              WHERE deleted_at IS NULL;
          `);
        } else if (migration.version === 18) {
          this.#db.exec(migration.sql);
          const revCols = this.#db
            .prepare("PRAGMA table_info('thread_environment_revisions')")
            .all() as Array<{ name: string }>;
          const existingRevCols = new Set(revCols.map((c) => String(c.name)));
          if (!existingRevCols.has("environment_id")) {
            this.#db.exec(
              "ALTER TABLE thread_environment_revisions ADD COLUMN environment_id TEXT",
            );
          }
          const grantCols = this.#db
            .prepare("PRAGMA table_info('device_execution_grants')")
            .all() as Array<{ name: string }>;
          const existingGrantCols = new Set(
            grantCols.map((c) => String(c.name)),
          );
          if (!existingGrantCols.has("environment_id")) {
            this.#db.exec(
              "ALTER TABLE device_execution_grants ADD COLUMN environment_id TEXT",
            );
          }
        } else if (migration.version === 19) {
          this.#db.exec(migration.sql);
          const draftCols = this.#db
            .prepare("PRAGMA table_info('compose_drafts')")
            .all() as Array<{ name: string }>;
          const existingDraftCols = new Set(
            draftCols.map((c) => String(c.name)),
          );
          if (!existingDraftCols.has("linked_records_json")) {
            this.#db.exec(
              "ALTER TABLE compose_drafts ADD COLUMN linked_records_json TEXT",
            );
          }
          if (!existingDraftCols.has("from_project_default")) {
            this.#db.exec(
              "ALTER TABLE compose_drafts ADD COLUMN from_project_default INTEGER NOT NULL DEFAULT 0",
            );
          }
        } else if (migration.version === 20) {
          this.#db.exec(migration.sql);

          const envCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('workspace_environments')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          if (!envCols.has("writable_repository_ids_json")) {
            this.#db.exec(
              "ALTER TABLE workspace_environments ADD COLUMN writable_repository_ids_json TEXT NOT NULL DEFAULT '[]'",
            );
          }
          this.#db.exec(`
            UPDATE workspace_environments
            SET writable_repository_ids_json = json_array(primary_repository_id)
            WHERE primary_repository_id IS NOT NULL
              AND primary_repository_id != ''
              AND writable_repository_ids_json = '[]';
          `);

          const checkoutCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('local_repository_checkouts')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          if (!checkoutCols.has("auto_discovered")) {
            this.#db.exec(
              "ALTER TABLE local_repository_checkouts ADD COLUMN auto_discovered INTEGER NOT NULL DEFAULT 0",
            );
          }

          const revCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('thread_environment_revisions')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          if (!revCols.has("worktree_bundle_id")) {
            this.#db.exec(
              "ALTER TABLE thread_environment_revisions ADD COLUMN worktree_bundle_id TEXT REFERENCES managed_worktree_bundles(id) ON DELETE SET NULL",
            );
          }
          if (!revCols.has("selection_json")) {
            this.#db.exec(
              "ALTER TABLE thread_environment_revisions ADD COLUMN selection_json TEXT",
            );
          }

          const rootCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('thread_environment_roots')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          const rootSqlRow = this.#db
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'thread_environment_roots'",
            )
            .get() as { sql?: string } | undefined;
          const needsRootRebuild =
            !rootCols.has("parent_root_repository_id") ||
            !rootCols.has("worktree_bundle_member_id") ||
            !String(rootSqlRow?.sql ?? "").includes("'writable'");
          if (needsRootRebuild) {
            this.#db.exec(`
              CREATE TABLE thread_environment_roots_v20 (
                id TEXT PRIMARY KEY,
                revision_id TEXT NOT NULL REFERENCES thread_environment_revisions(id) ON DELETE CASCADE,
                thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
                repository_id TEXT REFERENCES workspace_repositories(id) ON DELETE SET NULL,
                checkout_id TEXT REFERENCES local_repository_checkouts(id) ON DELETE SET NULL,
                role TEXT NOT NULL CHECK(role IN ('primary','writable','nested','reference')),
                access TEXT NOT NULL CHECK(access IN ('ro','rw')),
                resolved_root_path TEXT NOT NULL,
                repo_root_path TEXT,
                worktree_path TEXT,
                worktree_branch TEXT,
                base_ref TEXT,
                managed_worktree INTEGER NOT NULL DEFAULT 0,
                worktree_removed_at TEXT,
                parent_root_repository_id TEXT REFERENCES workspace_repositories(id) ON DELETE SET NULL,
                worktree_bundle_member_id TEXT REFERENCES managed_worktree_members(id) ON DELETE SET NULL
              );
              INSERT INTO thread_environment_roots_v20
                (id, revision_id, thread_id, repository_id, checkout_id, role, access,
                 resolved_root_path, repo_root_path, worktree_path, worktree_branch,
                 base_ref, managed_worktree, worktree_removed_at,
                 parent_root_repository_id, worktree_bundle_member_id)
              SELECT
                id, revision_id, thread_id, repository_id, checkout_id, role, access,
                resolved_root_path, repo_root_path, worktree_path, worktree_branch,
                base_ref, managed_worktree, worktree_removed_at, NULL, NULL
              FROM thread_environment_roots;
              DROP TABLE thread_environment_roots;
              ALTER TABLE thread_environment_roots_v20 RENAME TO thread_environment_roots;
              CREATE INDEX IF NOT EXISTS idx_env_roots_rev
                ON thread_environment_roots(revision_id);
              CREATE INDEX IF NOT EXISTS idx_env_roots_thread
                ON thread_environment_roots(thread_id);
            `);
          }

          const projDefaultCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('project_default_environments')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          if (!projDefaultCols.has("consented_authority_fingerprint")) {
            this.#db.exec(
              "ALTER TABLE project_default_environments ADD COLUMN consented_authority_fingerprint TEXT",
            );
          }

          const v20Tables = [
            "thread_environment_roots",
            "thread_environment_revisions",
            "managed_worktree_bundles",
            "managed_worktree_members",
            "parent_folder_exclusions",
          ];
          for (const tbl of v20Tables) {
            const fkViolations = this.#db
              .prepare(`PRAGMA foreign_key_check('${tbl}')`)
              .all() as Array<Record<string, unknown>>;
            if (fkViolations.length > 0) {
              throw new Error(
                `SQLite migration v20 foreign_key_check('${tbl}') failed with ${fkViolations.length} violation(s)`,
              );
            }
          }
        } else if (migration.version === 21) {
          const qiCols = new Set(
            (
              this.#db
                .prepare("PRAGMA table_info('queued_inputs')")
                .all() as Array<{ name: string }>
            ).map((c) => String(c.name)),
          );
          if (!qiCols.has("trigger_kind")) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN trigger_kind TEXT",
            );
          }
          if (!qiCols.has("source_child_thread_id")) {
            this.#db.exec(
              "ALTER TABLE queued_inputs ADD COLUMN source_child_thread_id TEXT",
            );
          }
        } else {
          this.#db.exec(migration.sql);
        }
        this.#db
          .prepare(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          )
          .run(migration.version, nowIso());
      });
    }
  }

  #withTx<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      enforceDbFilePermissions(this.#dbPath);
      return result;
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  #appendEventInTx(params: {
    readonly threadId: string;
    readonly turnId?: string | null;
    readonly providerSessionId?: string | null;
    readonly kind: string;
    readonly payload: Record<string, unknown>;
    readonly createdAt?: string;
  }): ThreadEvent {
    const seqRow = this.#db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE thread_id = ?",
      )
      .get(params.threadId) as { next_seq: number };
    const seq = Number(seqRow.next_seq);
    const eventId = randomUUID();
    const createdAt = params.createdAt ?? nowIso();
    this.#db
      .prepare(
        `INSERT INTO thread_events
         (thread_id, seq, event_id, turn_id, provider_session_id, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.threadId,
        seq,
        eventId,
        params.turnId ?? null,
        params.providerSessionId ?? null,
        params.kind,
        JSON.stringify(params.payload),
        createdAt,
      );
    return {
      threadId: params.threadId,
      seq,
      eventId,
      turnId: params.turnId ?? null,
      providerSessionId: params.providerSessionId ?? null,
      kind: params.kind,
      payload: params.payload,
      createdAt,
    } as unknown as ThreadEvent;
  }

  #deriveDefaultEnvironmentRoots(
    environmentKind: EnvironmentKind,
    environmentConfig: Record<string, unknown>,
  ): ThreadEnvironmentRootInput[] {
    if (environmentKind === "workspace-only") return [];
    const cwd =
      typeof environmentConfig["cwd"] === "string"
        ? environmentConfig["cwd"].trim()
        : "";
    if (!cwd) return [];
    const rawRepoId =
      typeof environmentConfig["repositoryId"] === "string" &&
      environmentConfig["repositoryId"].trim()
        ? environmentConfig["repositoryId"].trim()
        : null;
    const validRepoId =
      rawRepoId &&
      this.#db
        .prepare("SELECT 1 FROM workspace_repositories WHERE id = ?")
        .get(rawRepoId)
        ? rawRepoId
        : null;
    const repoRootPath =
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
        ? environmentConfig["repoDir"].trim()
        : typeof environmentConfig["repoRoot"] === "string" &&
            environmentConfig["repoRoot"].trim()
          ? environmentConfig["repoRoot"].trim()
          : null;
    return [
      {
        repositoryId: validRepoId,
        checkoutId: null,
        role: "primary",
        access: "rw",
        resolvedRootPath: cwd,
        repoRootPath,
        worktreePath: environmentKind === "git-worktree" ? cwd : null,
        worktreeBranch:
          typeof environmentConfig["branchName"] === "string"
            ? environmentConfig["branchName"]
            : null,
        baseRef:
          typeof environmentConfig["baseRef"] === "string"
            ? environmentConfig["baseRef"]
            : null,
        managedWorktree: Boolean(environmentConfig["managedWorktree"]),
        worktreeRemovedAt:
          typeof environmentConfig["worktreeRemovedAt"] === "string"
            ? environmentConfig["worktreeRemovedAt"]
            : null,
      },
    ];
  }

  #createEnvironmentRevisionInTx(params: {
    readonly threadId: string;
    readonly environmentId?: string | null;
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly localApprovalMode: LocalApprovalMode;
    readonly primaryRepositoryId: string | null;
    readonly worktreeBundleId?: string | null;
    readonly selection?: DraftEnvironmentSelection | null;
    readonly roots: readonly ThreadEnvironmentRootInput[];
    readonly createdAt: string;
  }): ThreadEnvironmentRevision {
    const seqRow = this.#db
      .prepare(
        "SELECT COALESCE(MAX(revision_number), 0) + 1 AS next_rev FROM thread_environment_revisions WHERE thread_id = ?",
      )
      .get(params.threadId) as { next_rev: number };
    const revisionNumber = Number(seqRow.next_rev);
    const revisionId = `rev_${randomUUID()}`;

    this.#db
      .prepare(
        `INSERT INTO thread_environment_revisions
         (id, thread_id, revision_number, environment_id, environment_kind, capability_profile, local_approval_mode, primary_repository_id, worktree_bundle_id, selection_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revisionId,
        params.threadId,
        revisionNumber,
        params.environmentId ?? null,
        params.environmentKind,
        params.capabilityProfile,
        params.localApprovalMode,
        params.primaryRepositoryId,
        params.worktreeBundleId ?? null,
        serializeDraftEnvironmentSelection(params.selection),
        params.createdAt,
      );

    const insertRoot = this.#db.prepare(
      `INSERT INTO thread_environment_roots
       (id, revision_id, thread_id, repository_id, checkout_id, role, access, resolved_root_path, repo_root_path, worktree_path, worktree_branch, base_ref, managed_worktree, worktree_removed_at, parent_root_repository_id, worktree_bundle_member_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const root of params.roots) {
      const rootId = root.id ?? `root_${randomUUID()}`;
      insertRoot.run(
        rootId,
        revisionId,
        params.threadId,
        root.repositoryId ?? null,
        root.checkoutId ?? null,
        root.role,
        root.access,
        root.resolvedRootPath,
        root.repoRootPath ?? null,
        root.worktreePath ?? null,
        root.worktreeBranch ?? null,
        root.baseRef ?? null,
        root.managedWorktree ? 1 : 0,
        root.worktreeRemovedAt ?? null,
        root.parentRootRepositoryId ?? null,
        root.worktreeBundleMemberId ?? null,
      );
    }

    this.#db
      .prepare(
        `UPDATE threads
         SET active_environment_revision_id = ?, primary_repository_id = ?
         WHERE id = ?`,
      )
      .run(revisionId, params.primaryRepositoryId, params.threadId);

    if (params.worktreeBundleId) {
      this.#db
        .prepare(
          `UPDATE managed_worktree_bundles
           SET status = 'active'
           WHERE id = ? AND thread_id = ? AND status = 'provisioning'`,
        )
        .run(params.worktreeBundleId, params.threadId);
    }

    const revRow = this.#db
      .prepare("SELECT * FROM thread_environment_revisions WHERE id = ?")
      .get(revisionId) as Record<string, unknown>;
    const rootRows = this.#db
      .prepare(
        `SELECT * FROM thread_environment_roots WHERE revision_id = ? ${ROOT_ROLE_ORDER_SQL}`,
      )
      .all(revisionId) as Array<Record<string, unknown>>;
    return mapThreadEnvironmentRevision(revRow, rootRows);
  }

  #buildThreadSummary(row: Record<string, unknown>): ThreadSummary {
    const threadId = String(row["id"]);
    const latestTurnRow = this.#db
      .prepare(
        "SELECT id, status, provider_session_id, started_at FROM turns WHERE thread_id = ? ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(threadId) as Record<string, unknown> | undefined;

    const latestSessionRow = this.#db
      .prepare(
        "SELECT provider_id, model, effort, updated_at FROM provider_sessions WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(threadId) as Record<string, unknown> | undefined;

    const lastSeqRow = this.#db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM thread_events WHERE thread_id = ?",
      )
      .get(threadId) as { max_seq: number };
    const lastSeq = Number(lastSeqRow.max_seq);

    const viewStateRow = this.#db
      .prepare("SELECT last_read_seq FROM thread_view_state WHERE thread_id = ?")
      .get(threadId) as { last_read_seq: number } | undefined;
    const lastReadSeq = viewStateRow ? Number(viewStateRow.last_read_seq) : 0;

    const unreadRow = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM thread_events
         WHERE thread_id = ? AND seq > ?
         AND kind IN (${ATTENTION_EVENT_SQL_LIST})`,
      )
      .get(threadId, lastReadSeq) as { cnt: number };

    const pendingInterRow = this.#db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM interactions WHERE thread_id = ? AND status = 'pending'",
      )
      .get(threadId) as { cnt: number };

    const queuedRow = this.#db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM queued_inputs WHERE thread_id = ? AND status = 'queued'",
      )
      .get(threadId) as { cnt: number };

    const childCountRow = this.#db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM threads WHERE parent_thread_id = ? AND archived_at IS NULL",
      )
      .get(threadId) as { cnt: number };

    const childPendingInterRow = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM interactions i
         INNER JOIN threads c ON c.id = i.thread_id
         WHERE c.parent_thread_id = ? AND c.archived_at IS NULL AND i.status = 'pending'`,
      )
      .get(threadId) as { cnt: number };

    const activeEnvironmentRevisionId =
      row["active_environment_revision_id"] != null
        ? String(row["active_environment_revision_id"])
        : null;
    const activeRevisionRow = activeEnvironmentRevisionId
      ? (this.#db
          .prepare(
            "SELECT selection_json FROM thread_environment_revisions WHERE id = ?",
          )
          .get(activeEnvironmentRevisionId) as
          | { selection_json: string | null }
          | undefined)
      : undefined;
    const activeEnvironmentSelection = parseDraftEnvironmentSelection(
      activeRevisionRow?.selection_json ?? null,
    );
    const environmentRoots = activeEnvironmentRevisionId
      ? (
          this.#db
            .prepare(
              `SELECT * FROM thread_environment_roots WHERE revision_id = ? ${ROOT_ROLE_ORDER_SQL}`,
            )
            .all(activeEnvironmentRevisionId) as Array<Record<string, unknown>>
        ).map(mapThreadEnvironmentRoot)
      : [];

    const explicitRecordRows = this.#db
      .prepare(
        `SELECT * FROM thread_records
         WHERE thread_id = ? AND link_role IN ('primary', 'linked')
         ORDER BY CASE WHEN link_role = 'primary' THEN 0 ELSE 1 END, created_at ASC`,
      )
      .all(threadId) as Array<Record<string, unknown>>;
    const explicitRecords = explicitRecordRows.map(mapThreadRecord);

    const parentThreadId =
      row["parent_thread_id"] != null ? String(row["parent_thread_id"]) : null;
    const originPromptRow = parentThreadId
      ? (this.#db
          .prepare(
            "SELECT json_extract(content_json, '$.text') AS text FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY seq ASC LIMIT 1",
          )
          .get(threadId) as { text: unknown } | undefined)
      : undefined;
    const originPrompt =
      parentThreadId &&
      originPromptRow &&
      typeof originPromptRow.text === "string"
        ? originPromptRow.text
        : null;

    const turnStatus = latestTurnRow ? String(latestTurnRow["status"]) : null;
    let status: ThreadSummaryStatus = "idle";
    let activeTurnId: string | null = null;
    if (
      turnStatus === "accepted" ||
      turnStatus === "running" ||
      turnStatus === "waiting_interaction"
    ) {
      status =
        turnStatus === "waiting_interaction"
          ? "waiting_interaction"
          : "running";
      activeTurnId = String(latestTurnRow!["id"]);
    } else if (
      turnStatus === "interrupted" ||
      turnStatus === "failed" ||
      turnStatus === "unknown_outcome"
    ) {
      status = turnStatus;
    }

    const envConfig = safeJsonParse<Record<string, unknown>>(
      String(row["environment_config_json"]),
      {},
    );
    const defaultProviderId =
      typeof envConfig["providerId"] === "string"
        ? envConfig["providerId"]
        : null;
    const defaultModel =
      typeof envConfig["model"] === "string" ? envConfig["model"] : null;
    const defaultEffort =
      typeof envConfig["effort"] === "string" ? envConfig["effort"] : null;

    const summaryProviderId =
      defaultProviderId ??
      (latestSessionRow ? String(latestSessionRow["provider_id"]) : null);
    const summaryModel =
      defaultProviderId !== null
        ? defaultModel
        : latestSessionRow && latestSessionRow["model"] != null
          ? String(latestSessionRow["model"])
          : defaultModel;
    const summaryEffort =
      defaultProviderId !== null
        ? defaultEffort
        : latestSessionRow && latestSessionRow["effort"] != null
          ? String(latestSessionRow["effort"])
          : defaultEffort;

    return {
      id: threadId,
      title: String(row["title"]),
      workspaceConnectionId: String(row["workspace_connection_id"]),
      archivedAt: row["archived_at"] != null ? String(row["archived_at"]) : null,
      pinned: Number(row["pinned"]) === 1,
      section: String(row["section"]),
      executionPolicy: safeJsonParse<ExecutionPolicy>(
        String(row["execution_policy_json"]),
        DEFAULT_EXECUTION_POLICY,
      ),
      environmentKind: String(
        row["environment_kind"],
      ) as ThreadSummary["environmentKind"],
      environmentConfig: envConfig,
      originKind: String(row["origin_kind"]),
      originRef: row["origin_ref"] != null ? String(row["origin_ref"]) : null,
      scheduleId: row["schedule_id"] != null ? String(row["schedule_id"]) : null,
      scheduleRunId:
        row["schedule_run_id"] != null ? String(row["schedule_run_id"]) : null,
      agentRunId: row["agent_run_id"] != null ? String(row["agent_run_id"]) : null,
      threadKey: row["thread_key"] != null ? String(row["thread_key"]) : null,
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
      status,
      activeTurnId,
      providerId: summaryProviderId,
      model: summaryModel,
      effort: summaryEffort,
      lastSeq,
      lastReadSeq,
      unreadCount: Number(unreadRow.cnt),
      pendingInteractionCount: Number(pendingInterRow.cnt),
      queuedInputCount: Number(queuedRow.cnt),
      hasTurns: latestTurnRow !== undefined,
      parentThreadId,
      originPrompt,
      isLead: Number(row["is_lead"] ?? 0) === 1,
      resolutionState: normalizeResolutionState(row["resolution_state"]),
      childOutcome: parseChildOutcomeSummary(
        row["child_outcome_json"],
        normalizeResolutionState(row["resolution_state"]),
      ),
      activeEnvironmentRevisionId,
      ...(activeEnvironmentSelection !== null
        ? { activeEnvironmentSelection }
        : {}),
      environmentRoots,
      explicitRecords,
      aggregatedWaitingCount:
        Number(pendingInterRow.cnt) + Number(childPendingInterRow.cnt),
      childCount: Number(childCountRow.cnt),
    };
  }

  handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "get_schema_info": {
        const migrations = this.#db
          .prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version ASC")
          .all();
        const pragmas = {
          journalMode: this.#db.prepare("PRAGMA journal_mode").get(),
          foreignKeys: this.#db.prepare("PRAGMA foreign_keys").get(),
          synchronous: this.#db.prepare("PRAGMA synchronous").get(),
          busyTimeout: this.#db.prepare("PRAGMA busy_timeout").get(),
        };
        const tables = (
          this.#db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        return { migrations, pragmas, tables };
      }

      case "upsert_connection": {
        const conn = params["connection"] as WorkspaceConnection;
        this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO workspace_connections
               (id, kind, name, base_url, installation_id, member_id, member_role, generation, status, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 kind = excluded.kind,
                 name = excluded.name,
                 base_url = excluded.base_url,
                 installation_id = excluded.installation_id,
                 member_id = excluded.member_id,
                 member_role = excluded.member_role,
                 generation = excluded.generation,
                 status = excluded.status,
                 updated_at = excluded.updated_at`,
            )
            .run(
              conn.id,
              conn.kind,
              conn.name,
              conn.baseUrl,
              conn.installationId,
              conn.memberId,
              conn.memberRole,
              conn.generation,
              conn.status,
              conn.updatedAt,
            );
        });
        return conn;
      }

      case "list_connections": {
        const rows = this.#db
          .prepare("SELECT * FROM workspace_connections ORDER BY kind ASC, name ASC")
          .all() as Array<Record<string, unknown>>;
        return rows.map(mapConnection);
      }

      case "get_connection": {
        const row = this.#db
          .prepare("SELECT * FROM workspace_connections WHERE id = ?")
          .get(String(params["id"])) as Record<string, unknown> | undefined;
        return row ? mapConnection(row) : null;
      }

      case "create_thread": {
        const p = params as {
          id: string;
          title: string;
          workspaceConnectionId: string;
          executionPolicy: ExecutionPolicy;
          environmentKind: string;
          environmentConfig: Record<string, unknown>;
          originKind: string;
          originRef: string | null;
          scheduleId?: string | null;
          scheduleRunId?: string | null;
          agentRunId?: string | null;
          threadKey?: string | null;
          section?: string;
          pinned?: boolean;
          parentThreadId?: string | null;
          primaryRepositoryId?: string | null;
          worktreeBundleId?: string | null;
          environmentSelection?: DraftEnvironmentSelection | null;
          environmentRoots?: readonly ThreadEnvironmentRootInput[];
          connection?: WorkspaceConnection | null;
        };
        const ts = nowIso();
        const envKind = normalizeEnvironmentKind(p.environmentKind);
        const envCfg = p.environmentConfig ?? {};
        const primaryRepositoryId =
          p.primaryRepositoryId !== undefined
            ? p.primaryRepositoryId
            : typeof envCfg["repositoryId"] === "string" &&
                envCfg["repositoryId"].trim()
              ? envCfg["repositoryId"].trim()
              : null;
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO threads
               (id, title, workspace_connection_id, parent_thread_id, primary_repository_id, archived_at, pinned, section, execution_policy_json, environment_kind, environment_config_json, origin_kind, origin_ref, schedule_id, schedule_run_id, agent_run_id, thread_key, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.id,
              p.title,
              p.workspaceConnectionId,
              p.parentThreadId ?? null,
              primaryRepositoryId,
              p.pinned ? 1 : 0,
              p.section ?? "default",
              JSON.stringify(p.executionPolicy),
              envKind,
              JSON.stringify(envCfg),
              p.originKind,
              p.originRef ?? null,
              p.scheduleId ?? null,
              p.scheduleRunId ?? null,
              p.agentRunId ?? null,
              p.threadKey ?? null,
              ts,
              ts,
            );

          this.#db
            .prepare(
              `INSERT INTO thread_view_state
               (thread_id, draft_text, last_read_seq, scroll_offset, context_rail_open, updated_at)
               VALUES (?, '', 0, 0, 0, ?)`,
            )
            .run(p.id, ts);

          if (p.connection) {
            this.#db
              .prepare(
                `INSERT INTO thread_workspaces
                 (thread_id, workspace_connection_id, alias, installation_id, member_id, connection_generation, attached_at, detached_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
              )
              .run(
                p.id,
                p.connection.id,
                p.connection.name,
                p.connection.installationId,
                p.connection.memberId,
                p.connection.generation,
                ts,
              );
          }

          const rootsToInsert =
            p.environmentRoots !== undefined
              ? p.environmentRoots
              : this.#deriveDefaultEnvironmentRoots(envKind, envCfg);
          const envIdForRev =
            typeof envCfg["environmentId"] === "string" &&
            envCfg["environmentId"].trim()
              ? envCfg["environmentId"].trim()
              : null;
          this.#createEnvironmentRevisionInTx({
            threadId: p.id,
            environmentId: envIdForRev,
            environmentKind: envKind,
            capabilityProfile: p.executionPolicy.capabilityProfile,
            localApprovalMode: normalizeLocalApprovalMode(
              p.executionPolicy.localApprovalMode,
            ),
            primaryRepositoryId,
            worktreeBundleId: p.worktreeBundleId ?? null,
            selection: p.environmentSelection ?? null,
            roots: rootsToInsert,
            createdAt: ts,
          });

          const threadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const threadSummary = this.#buildThreadSummary(threadRow);
          const event = this.#appendEventInTx({
            threadId: p.id,
            kind: "thread_created",
            payload: {
              title: p.title,
              workspaceConnectionId: p.workspaceConnectionId,
              environmentKind: p.environmentKind,
              capabilityProfile: p.executionPolicy.capabilityProfile,
              thread: threadSummary,
            },
            createdAt: ts,
          });

          const refreshedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          return {
            thread: this.#buildThreadSummary(refreshedRow),
            event,
          };
        });
      }

      case "list_threads": {
        const workspaceConnectionId = params["workspaceConnectionId"] as
          | string
          | undefined;
        const includeArchived = Boolean(params["includeArchived"]);
        const clauses: string[] = [];
        const args: unknown[] = [];
        if (workspaceConnectionId) {
          clauses.push("workspace_connection_id = ?");
          args.push(workspaceConnectionId);
        }
        if (!includeArchived) {
          clauses.push("archived_at IS NULL");
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
          .prepare(
            `SELECT * FROM threads ${where} ORDER BY pinned DESC, updated_at DESC`,
          )
          .all(...(args as string[])) as Array<Record<string, unknown>>;
        return rows.map((row) => this.#buildThreadSummary(row));
      }

      case "get_thread": {
        const threadId = String(params["threadId"]);
        const row = this.#db
          .prepare("SELECT * FROM threads WHERE id = ?")
          .get(threadId) as Record<string, unknown> | undefined;
        return row ? this.#buildThreadSummary(row) : null;
      }

      case "update_thread_run_metadata": {
        const p = params as {
          threadId: string;
          originKind?: string;
          originRef?: string | null;
          scheduleId?: string | null;
          scheduleRunId?: string | null;
          agentRunId?: string | null;
          threadKey?: string | null;
          title?: string;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown> | undefined;
          if (!existing) {
            throw new Error(`Thread not found: ${p.threadId}`);
          }
          const sets: string[] = ["updated_at = ?"];
          const args: Array<string | null> = [ts];
          if (p.title !== undefined) {
            sets.push("title = ?");
            args.push(p.title);
          }
          if (p.originKind !== undefined) {
            sets.push("origin_kind = ?");
            args.push(p.originKind);
          }
          if (p.originRef !== undefined) {
            sets.push("origin_ref = ?");
            args.push(p.originRef);
          }
          if (p.scheduleId !== undefined) {
            sets.push("schedule_id = ?");
            args.push(p.scheduleId);
          }
          if (p.scheduleRunId !== undefined) {
            sets.push("schedule_run_id = ?");
            args.push(p.scheduleRunId);
          }
          if (p.agentRunId !== undefined) {
            sets.push("agent_run_id = ?");
            args.push(p.agentRunId);
          }
          if (p.threadKey !== undefined) {
            sets.push("thread_key = ?");
            args.push(p.threadKey);
          }
          args.push(p.threadId);
          this.#db
            .prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`)
            .run(...args);
          const updated = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          return this.#buildThreadSummary(updated);
        });
      }

      case "find_thread_by_schedule_or_run": {
        const p = params as {
          workspaceConnectionId: string;
          scheduleId?: string;
          threadKey?: string;
          scheduleRunId?: string;
          agentRunId?: string;
          installationId?: string;
          memberId?: string;
        };
        const installationId = p.installationId?.trim() ?? "";
        const memberId = p.memberId?.trim() ?? "";
        if (!installationId || !memberId) {
          return null;
        }
        const principalJoin = `
          FROM threads t
          INNER JOIN thread_workspaces tw
            ON tw.thread_id = t.id
           AND tw.workspace_connection_id = t.workspace_connection_id
          WHERE t.workspace_connection_id = ?
            AND tw.installation_id = ?
            AND tw.member_id = ?
            AND tw.detached_at IS NULL
        `;

        let row: Record<string, unknown> | undefined;
        if (p.agentRunId) {
          row = this.#db
            .prepare(
              `SELECT t.* ${principalJoin}
                 AND (t.agent_run_id = ? OR t.id = ?)
               ORDER BY t.updated_at DESC
               LIMIT 1`,
            )
            .get(
              p.workspaceConnectionId,
              installationId,
              memberId,
              p.agentRunId,
              `paired-agent:${p.agentRunId}`,
            ) as Record<string, unknown> | undefined;
        }
        if (!row && p.scheduleRunId) {
          row = this.#db
            .prepare(
              `SELECT t.* ${principalJoin}
                 AND (
                   t.schedule_run_id = ?
                   OR EXISTS (
                     SELECT 1 FROM turns tr
                     WHERE tr.thread_id = t.id
                       AND (tr.id = ? OR tr.id LIKE ?)
                   )
                 )
               ORDER BY t.updated_at DESC
               LIMIT 1`,
            )
            .get(
              p.workspaceConnectionId,
              installationId,
              memberId,
              p.scheduleRunId,
              `turn-${p.scheduleRunId}`,
              `turn-${p.scheduleRunId}-s%`,
            ) as Record<string, unknown> | undefined;
        }
        if (!row && p.threadKey) {
          row = this.#db
            .prepare(
              `SELECT t.* ${principalJoin}
                 AND t.thread_key = ?
               ORDER BY t.updated_at DESC
               LIMIT 1`,
            )
            .get(
              p.workspaceConnectionId,
              installationId,
              memberId,
              p.threadKey,
            ) as Record<string, unknown> | undefined;
        }
        if (!row && p.scheduleId && !p.scheduleRunId && !p.agentRunId) {
          row = this.#db
            .prepare(
              `SELECT t.* ${principalJoin}
                 AND t.schedule_id = ?
               ORDER BY t.updated_at DESC
               LIMIT 1`,
            )
            .get(
              p.workspaceConnectionId,
              installationId,
              memberId,
              p.scheduleId,
            ) as Record<string, unknown> | undefined;
        }
        return row ? this.#buildThreadSummary(row) : null;
      }

      case "get_turn_lifecycle_state": {
        const threadId = String(params["threadId"]);
        const turnId =
          typeof params["turnId"] === "string" && params["turnId"].trim()
            ? params["turnId"].trim()
            : null;
        const interactionId =
          typeof params["interactionId"] === "string" &&
          params["interactionId"].trim()
            ? params["interactionId"].trim()
            : null;
        const includeQueued = params["includeQueued"] !== false;
        const includeSessions = params["includeSessions"] === true;
        const includeResumeMessages = params["includeResumeMessages"] === true;
        const includeActiveAttachments =
          params["includeActiveAttachments"] === true;

        const threadRow = this.#db
          .prepare("SELECT * FROM threads WHERE id = ?")
          .get(threadId) as Record<string, unknown> | undefined;
        if (!threadRow) {
          throw new Error(`Thread not found: ${threadId}`);
        }
        const thread = this.#buildThreadSummary(threadRow);
        const turnRows = this.#db
          .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY turn_seq ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const turns = turnRows.map(mapTurn);
        const turn = turnId ? (turns.find((t) => t.id === turnId) ?? null) : null;

        const interactionRows = (
          turnId && interactionId
            ? this.#db
                .prepare(
                  "SELECT * FROM interactions WHERE thread_id = ? AND (turn_id = ? OR id = ? OR status = 'pending') ORDER BY created_at ASC",
                )
                .all(threadId, turnId, interactionId)
            : turnId
              ? this.#db
                  .prepare(
                    "SELECT * FROM interactions WHERE thread_id = ? AND (turn_id = ? OR status = 'pending') ORDER BY created_at ASC",
                  )
                  .all(threadId, turnId)
              : interactionId
                ? this.#db
                    .prepare(
                      "SELECT * FROM interactions WHERE thread_id = ? AND (id = ? OR status = 'pending') ORDER BY created_at ASC",
                    )
                    .all(threadId, interactionId)
                : this.#db
                    .prepare(
                      "SELECT * FROM interactions WHERE thread_id = ? ORDER BY created_at ASC",
                    )
                    .all(threadId)
        ) as Array<Record<string, unknown>>;

        const toolExecRows = (
          turnId
            ? this.#db
                .prepare(
                  "SELECT * FROM tool_executions WHERE thread_id = ? AND turn_id = ? ORDER BY created_at ASC",
                )
                .all(threadId, turnId)
            : this.#db
                .prepare(
                  "SELECT * FROM tool_executions WHERE thread_id = ? ORDER BY created_at ASC",
                )
                .all(threadId)
        ) as Array<Record<string, unknown>>;

        const queuedInputs = includeQueued
          ? (
              this.#db
                .prepare(
                  "SELECT * FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC",
                )
                .all(threadId) as Array<Record<string, unknown>>
            ).map(mapQueuedInput)
          : [];

        const providerSessions = includeSessions
          ? (
              this.#db
                .prepare(
                  "SELECT * FROM provider_sessions WHERE thread_id = ? ORDER BY created_at ASC",
                )
                .all(threadId) as Array<Record<string, unknown>>
            ).map(mapProviderSession)
          : [];

        let assistantMessageForTurn: ThreadMessage | null = null;
        if (turnId) {
          const msgRow = this.#db
            .prepare(
              "SELECT * FROM messages WHERE thread_id = ? AND turn_id = ? AND role = 'assistant' ORDER BY seq DESC, created_at DESC LIMIT 1",
            )
            .get(threadId, turnId) as Record<string, unknown> | undefined;
          if (msgRow) {
            assistantMessageForTurn = mapMessage(msgRow);
          }
        }

        const resumeMessages = includeResumeMessages
          ? (
              this.#db
                .prepare(
                  `SELECT * FROM messages
                   WHERE thread_id = ? AND finalized = 1 AND role IN ('user', 'assistant')
                   ORDER BY seq DESC, created_at DESC
                   LIMIT 8`,
                )
                .all(threadId) as Array<Record<string, unknown>>
            )
              .reverse()
              .map(mapMessage)
          : [];

        let activeTurnAttachments: ThreadAttachment[] = [];
        if (includeActiveAttachments) {
          const attRows = this.#db
            .prepare(
              `SELECT m.attachments_json FROM messages m
               INNER JOIN turns t ON t.id = m.turn_id
               WHERE m.thread_id = ? AND t.status IN ('accepted', 'running', 'waiting_interaction')`,
            )
            .all(threadId) as Array<{ attachments_json: string }>;
          for (const r of attRows) {
            const parsed = safeJsonParse<ThreadAttachment[]>(
              String(r.attachments_json),
              [],
            );
            activeTurnAttachments = activeTurnAttachments.concat(parsed);
          }
        }

        return {
          thread,
          turns,
          turn,
          interactions: interactionRows.map(mapInteraction),
          toolExecutions: toolExecRows.map(mapToolExecution),
          queuedInputs,
          providerSessions,
          assistantMessageForTurn,
          resumeMessages,
          activeTurnAttachments,
        };
      }

      case "get_thread_snapshot": {
        const threadId = String(params["threadId"]);
        const rawMsgLimit = Number(
          params["messageLimit"] ?? DEFAULT_MESSAGE_PAGE_LIMIT,
        );
        const messageLimit = Number.isFinite(rawMsgLimit)
          ? Math.max(1, Math.min(MAX_MESSAGE_PAGE_LIMIT, Math.floor(rawMsgLimit)))
          : DEFAULT_MESSAGE_PAGE_LIMIT;
        const threadRow = this.#db
          .prepare("SELECT * FROM threads WHERE id = ?")
          .get(threadId) as Record<string, unknown> | undefined;
        if (!threadRow) {
          throw new Error(`Thread not found: ${threadId}`);
        }
        const thread = this.#buildThreadSummary(threadRow);
        const viewStateRow = this.#db
          .prepare("SELECT * FROM thread_view_state WHERE thread_id = ?")
          .get(threadId) as Record<string, unknown> | undefined;
        const descMessageRows = this.#db
          .prepare(
            "SELECT * FROM messages WHERE thread_id = ? ORDER BY seq DESC, created_at DESC LIMIT ?",
          )
          .all(threadId, messageLimit + 1) as Array<Record<string, unknown>>;
        const hasMoreByLimit = descMessageRows.length > messageLimit;
        const boundedCandidateRows = hasMoreByLimit
          ? descMessageRows.slice(0, messageLimit)
          : descMessageRows;

        const latestTurnId =
          boundedCandidateRows.length > 0 &&
          boundedCandidateRows[0]!["turn_id"] != null
            ? String(boundedCandidateRows[0]!["turn_id"])
            : null;
        const keptDescMessages: ThreadMessage[] = [];
        let totalMsgBytes = 0;
        let droppedByBudget = false;
        for (let i = 0; i < boundedCandidateRows.length; i++) {
          const mapped = mapMessage(boundedCandidateRows[i]!);
          const msgBytes = Buffer.byteLength(JSON.stringify(mapped), "utf8");
          const isLatestTurn =
            i === 0 ||
            (latestTurnId !== null && mapped.turnId === latestTurnId);
          if (
            !isLatestTurn &&
            totalMsgBytes + msgBytes > MAX_SNAPSHOT_MESSAGES_BYTES
          ) {
            droppedByBudget = true;
            break;
          }
          totalMsgBytes += msgBytes;
          keptDescMessages.push(mapped);
        }
        const messages = keptDescMessages.reverse();
        const hasMoreMessages = hasMoreByLimit || droppedByBudget;
        const oldestMessageSeq =
          messages.length > 0 ? messages[0]!.seq : null;

        const turnRows = this.#db
          .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY turn_seq ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const interactionRows = this.#db
          .prepare("SELECT * FROM interactions WHERE thread_id = ? ORDER BY created_at ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const queuedRows = this.#db
          .prepare(
            "SELECT * FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC",
          )
          .all(threadId) as Array<Record<string, unknown>>;
        const recordRows = this.#db
          .prepare("SELECT * FROM thread_records WHERE thread_id = ? ORDER BY created_at ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const toolRows = this.#db
          .prepare("SELECT * FROM tool_executions WHERE thread_id = ? ORDER BY created_at ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const sessionRows = this.#db
          .prepare("SELECT * FROM provider_sessions WHERE thread_id = ? ORDER BY created_at ASC")
          .all(threadId) as Array<Record<string, unknown>>;
        const toolCallEventRows = this.#db
          .prepare(
            "SELECT * FROM thread_events WHERE thread_id = ? AND kind = 'tool_call' ORDER BY seq ASC",
          )
          .all(threadId) as Array<Record<string, unknown>>;
        let filteredToolCallRows = toolCallEventRows;
        if (hasMoreMessages) {
          const includedTurnIds = new Set<string>();
          for (const m of messages) {
            if (m.turnId) includedTurnIds.add(m.turnId);
          }
          if (thread.activeTurnId) {
            includedTurnIds.add(thread.activeTurnId);
          }
          filteredToolCallRows = toolCallEventRows.filter(
            (r) =>
              r["turn_id"] != null &&
              includedTurnIds.has(String(r["turn_id"])),
          );
        }

        const turns = turnRows.map(mapTurn);
        const interactions = interactionRows.map(mapInteraction);
        const queuedInputs = queuedRows.map(mapQueuedInput);
        const records = recordRows.map(mapThreadRecord);
        const toolExecutions = toolRows.map(mapToolExecution);
        const toolCalls = reduceToolCallEvents(filteredToolCallRows);
        const providerSessions = sessionRows.map(mapProviderSession);

        const protectedTurnIds = new Set<string>();
        if (turns.length > 0) {
          protectedTurnIds.add(turns[turns.length - 1]!.id);
        }
        if (thread.activeTurnId) {
          protectedTurnIds.add(thread.activeTurnId);
        }
        for (const t of turns) {
          if (
            t.status === "accepted" ||
            t.status === "running" ||
            t.status === "waiting_interaction"
          ) {
            protectedTurnIds.add(t.id);
          }
        }

        const viewState = mapViewState(threadId, viewStateRow);
        const msgs = [...messages];
        const turnsArr = [...turns];
        const inters = [...interactions];
        const recs = [...records];
        const execs = [...toolExecutions];
        const tCalls = [...toolCalls];
        const sessions = [...providerSessions];
        let boundedHasMoreMessages = hasMoreMessages;

        const buildSnapshot = (): ThreadSnapshot => ({
          thread,
          viewState,
          messages: msgs,
          turns: turnsArr,
          interactions: inters,
          queuedInputs,
          records: recs,
          toolExecutions: execs,
          toolCalls: tCalls,
          providerSessions: sessions,
          lastSeq: thread.lastSeq,
          hasMoreMessages: boundedHasMoreMessages,
          oldestMessageSeq: msgs.length > 0 ? msgs[0]!.seq : null,
        });

        let snapshot = buildSnapshot();
        while (
          Buffer.byteLength(JSON.stringify(snapshot), "utf8") >
          MAX_SNAPSHOT_SERIALIZED_BYTES
        ) {
          let trimmed = false;

          const tcIdx = tCalls.findIndex(
            (tc) => !tc.turnId || !protectedTurnIds.has(tc.turnId),
          );
          if (tcIdx !== -1) {
            tCalls.splice(tcIdx, 1);
            trimmed = true;
          } else {
            const teIdx = execs.findIndex(
              (te) => !protectedTurnIds.has(te.turnId),
            );
            if (teIdx !== -1) {
              execs.splice(teIdx, 1);
              trimmed = true;
            } else {
              const intIdx = inters.findIndex(
                (i) =>
                  i.status !== "pending" &&
                  (!i.turnId || !protectedTurnIds.has(i.turnId)),
              );
              if (intIdx !== -1) {
                inters.splice(intIdx, 1);
                trimmed = true;
              } else {
                const turnIdx = turnsArr.findIndex(
                  (t) => !protectedTurnIds.has(t.id),
                );
                if (turnIdx !== -1) {
                  turnsArr.splice(turnIdx, 1);
                  trimmed = true;
                } else if (msgs.length > 1) {
                  const removableMsgIdx = msgs.findIndex(
                    (m) => !m.turnId || !protectedTurnIds.has(m.turnId),
                  );
                  if (removableMsgIdx !== -1) {
                    msgs.splice(removableMsgIdx, 1);
                  } else {
                    msgs.shift();
                  }
                  boundedHasMoreMessages = true;
                  trimmed = true;
                } else if (sessions.length > 1) {
                  sessions.shift();
                  trimmed = true;
                } else if (recs.length > 0) {
                  recs.shift();
                  trimmed = true;
                }
              }
            }
          }

          if (!trimmed) break;
          snapshot = buildSnapshot();
        }

        while (
          Buffer.byteLength(JSON.stringify(snapshot), "utf8") >
          MAX_SNAPSHOT_SERIALIZED_BYTES
        ) {
          let trimmed = false;
          if (tCalls.length > 0) {
            tCalls.shift();
            trimmed = true;
          } else {
            const safeExecIdx = execs.findIndex(
              (te) =>
                te.status === "succeeded" ||
                te.status === "failed" ||
                te.status === "denied",
            );
            if (safeExecIdx !== -1) {
              execs.splice(safeExecIdx, 1);
              trimmed = true;
            } else {
              const safeInterIdx = inters.findIndex(
                (i) => i.status !== "pending",
              );
              if (safeInterIdx !== -1) {
                inters.splice(safeInterIdx, 1);
                trimmed = true;
              } else if (msgs.length > 0) {
                msgs.shift();
                boundedHasMoreMessages = true;
                trimmed = true;
              } else if (turnsArr.length > 1) {
                turnsArr.shift();
                trimmed = true;
              } else if (sessions.length > 0) {
                sessions.shift();
                trimmed = true;
              } else if (recs.length > 0) {
                recs.shift();
                trimmed = true;
              }
            }
          }
          if (!trimmed) break;
          snapshot = buildSnapshot();
        }

        const finalSnapBytes = Buffer.byteLength(
          JSON.stringify(snapshot),
          "utf8",
        );
        if (finalSnapBytes > MAX_SNAPSHOT_SERIALIZED_BYTES) {
          throw new Error(
            `PAYLOAD_TOO_LARGE: Thread snapshot (${finalSnapBytes} bytes) exceeds ${MAX_SNAPSHOT_SERIALIZED_BYTES} byte NDJSON cap`,
          );
        }
        return snapshot;
      }

      case "get_messages": {
        const threadId = String(params["threadId"]);
        const beforeSeq = Number(params["beforeSeq"]);
        const rawLimit = Number(params["limit"] ?? 100);
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(MAX_MESSAGE_PAGE_LIMIT, Math.floor(rawLimit)))
          : 100;
        const threadRow = this.#db
          .prepare("SELECT id FROM threads WHERE id = ?")
          .get(threadId) as Record<string, unknown> | undefined;
        if (!threadRow) {
          throw new Error(`Thread not found: ${threadId}`);
        }
        const descRows = this.#db
          .prepare(
            "SELECT * FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC, created_at DESC LIMIT ?",
          )
          .all(threadId, beforeSeq, limit + 1) as Array<Record<string, unknown>>;
        const hasMoreByLimit = descRows.length > limit;
        const candidateRows = hasMoreByLimit ? descRows.slice(0, limit) : descRows;

        const candidateTurnIds = new Set<string>();
        for (const r of candidateRows) {
          if (r["turn_id"] != null) {
            candidateTurnIds.add(String(r["turn_id"]));
          }
        }
        const allReducedToolCalls =
          candidateTurnIds.size > 0
            ? reduceToolCallEvents(
                (
                  this.#db
                    .prepare(
                      "SELECT * FROM thread_events WHERE thread_id = ? AND kind = 'tool_call' ORDER BY seq ASC",
                    )
                    .all(threadId) as Array<Record<string, unknown>>
                ).filter(
                  (r) =>
                    r["turn_id"] != null &&
                    candidateTurnIds.has(String(r["turn_id"])),
                ),
              )
            : [];

        const keptDesc: ThreadMessage[] = [];
        let keptToolCalls: ThreadToolCallRecord[] = [];
        let droppedByBudget = false;

        for (let i = 0; i < candidateRows.length; i++) {
          const mapped = mapMessage(candidateRows[i]!);
          const nextDesc = [...keptDesc, mapped];
          const nextMessages = [...nextDesc].reverse();
          const nextTurnIds = new Set<string>();
          for (const m of nextMessages) {
            if (m.turnId) nextTurnIds.add(m.turnId);
          }
          const nextToolCalls = allReducedToolCalls.filter(
            (tc) => tc.turnId !== null && nextTurnIds.has(tc.turnId),
          );
          const candidateResponse = {
            messages: nextMessages,
            toolCalls: nextToolCalls,
            hasMore: false,
            oldestSeq: nextMessages[0]!.seq,
          };
          const serializedBytes = Buffer.byteLength(
            JSON.stringify(candidateResponse),
            "utf8",
          );
          if (serializedBytes > MAX_MESSAGES_PAGE_BYTES) {
            if (i === 0) {
              throw new Error(
                `PAYLOAD_TOO_LARGE: Message seq ${mapped.seq} and its tool calls (${serializedBytes} bytes) exceed ${MAX_MESSAGES_PAGE_BYTES} byte NDJSON cap`,
              );
            }
            droppedByBudget = true;
            break;
          }
          keptDesc.push(mapped);
          keptToolCalls = nextToolCalls;
        }

        const messages = keptDesc.reverse();
        const hasMore = hasMoreByLimit || droppedByBudget;
        const oldestSeq = messages.length > 0 ? messages[0]!.seq : null;

        return {
          messages,
          toolCalls: keptToolCalls,
          hasMore,
          oldestSeq,
        };
      }

      case "get_message": {
        const threadId = String(params["threadId"]);
        const messageId = String(params["messageId"]);
        const row = this.#db
          .prepare(
            "SELECT * FROM messages WHERE id = ? AND thread_id = ? LIMIT 1",
          )
          .get(messageId, threadId) as Record<string, unknown> | undefined;
        return row ? mapMessage(row) : null;
      }

      case "archive_thread": {
        const threadId = String(params["threadId"]);
        const archived = params["archived"] !== false;
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT id FROM threads WHERE id = ?")
            .get(threadId);
          if (!existing) throw new Error(`Thread not found: ${threadId}`);
          this.#db
            .prepare("UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?")
            .run(archived ? ts : null, ts, threadId);
          const event = this.#appendEventInTx({
            threadId,
            kind: "thread_archived",
            payload: { archived, archivedAt: archived ? ts : null },
            createdAt: ts,
          });
          const row = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(threadId) as Record<string, unknown>;
          return { thread: this.#buildThreadSummary(row), event };
        });
      }

      case "update_thread_environment": {
        const p = params as {
          threadId: string;
          executionPolicy: ExecutionPolicy;
          environmentKind: string;
          localApprovalMode?: LocalApprovalMode;
          environmentConfig: Record<string, unknown>;
          primaryRepositoryId?: string | null;
          worktreeBundleId?: string | null;
          environmentSelection?: DraftEnvironmentSelection | null;
          environmentRoots?: readonly ThreadEnvironmentRootInput[];
        };
        const ts = nowIso();
        const effectiveLocalApprovalMode =
          p.localApprovalMode ?? p.executionPolicy.localApprovalMode;
        const storedPolicy: ExecutionPolicy = effectiveLocalApprovalMode
          ? {
              ...p.executionPolicy,
              localApprovalMode: effectiveLocalApprovalMode,
            }
          : p.executionPolicy;
        const envKind = normalizeEnvironmentKind(p.environmentKind);
        const envCfg = p.environmentConfig ?? {};
        const primaryRepositoryId =
          p.primaryRepositoryId !== undefined
            ? p.primaryRepositoryId
            : typeof envCfg["repositoryId"] === "string" &&
                envCfg["repositoryId"].trim()
              ? envCfg["repositoryId"].trim()
              : null;
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT id FROM threads WHERE id = ?")
            .get(p.threadId);
          if (!existing) throw new Error(`Thread not found: ${p.threadId}`);
          this.#db
            .prepare(
              `UPDATE threads
               SET execution_policy_json = ?,
                   environment_kind = ?,
                   environment_config_json = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(
              JSON.stringify(storedPolicy),
              envKind,
              JSON.stringify(envCfg),
              ts,
              p.threadId,
            );

          const rootsToInsert =
            p.environmentRoots !== undefined
              ? p.environmentRoots
              : this.#deriveDefaultEnvironmentRoots(envKind, envCfg);
          const envIdForRev =
            typeof envCfg["environmentId"] === "string" &&
            envCfg["environmentId"].trim()
              ? envCfg["environmentId"].trim()
              : null;
          this.#createEnvironmentRevisionInTx({
            threadId: p.threadId,
            environmentId: envIdForRev,
            environmentKind: envKind,
            capabilityProfile: storedPolicy.capabilityProfile,
            localApprovalMode: normalizeLocalApprovalMode(
              storedPolicy.localApprovalMode,
            ),
            primaryRepositoryId,
            worktreeBundleId: p.worktreeBundleId ?? null,
            selection: p.environmentSelection ?? null,
            roots: rootsToInsert,
            createdAt: ts,
          });

          const updatedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          const updatedSummary = this.#buildThreadSummary(updatedRow);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "environment_updated",
            payload: {
              capabilityProfile: storedPolicy.capabilityProfile,
              environmentKind: envKind,
              ...(effectiveLocalApprovalMode
                ? { localApprovalMode: effectiveLocalApprovalMode }
                : {}),
              cwd: typeof envCfg["cwd"] === "string" ? envCfg["cwd"] : null,
              isGitRepo: Boolean(envCfg["isGitRepo"]),
              ...(typeof envCfg["worktreeRemovedAt"] === "string"
                ? { worktreeRemovedAt: envCfg["worktreeRemovedAt"] }
                : {}),
              thread: updatedSummary,
            },
            createdAt: ts,
          });
          const row = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          return { thread: this.#buildThreadSummary(row), event };
        });
      }

      case "get_active_environment_revision": {
        const threadId = String(params["threadId"]);
        const threadRow = this.#db
          .prepare("SELECT active_environment_revision_id FROM threads WHERE id = ?")
          .get(threadId) as { active_environment_revision_id: string | null } | undefined;
        if (!threadRow || !threadRow.active_environment_revision_id) {
          return null;
        }
        const revRow = this.#db
          .prepare("SELECT * FROM thread_environment_revisions WHERE id = ?")
          .get(threadRow.active_environment_revision_id) as
          | Record<string, unknown>
          | undefined;
        if (!revRow) return null;
        const rootRows = this.#db
          .prepare(
            `SELECT * FROM thread_environment_roots WHERE revision_id = ? ${ROOT_ROLE_ORDER_SQL}`,
          )
          .all(threadRow.active_environment_revision_id) as Array<
          Record<string, unknown>
        >;
        return mapThreadEnvironmentRevision(revRow, rootRows);
      }

      case "list_environment_revisions": {
        const threadId = String(params["threadId"]);
        const revRows = this.#db
          .prepare(
            "SELECT * FROM thread_environment_revisions WHERE thread_id = ? ORDER BY revision_number ASC",
          )
          .all(threadId) as Array<Record<string, unknown>>;
        return revRows.map((revRow) => {
          const revId = String(revRow["id"]);
          const rootRows = this.#db
            .prepare(
              `SELECT * FROM thread_environment_roots WHERE revision_id = ? ${ROOT_ROLE_ORDER_SQL}`,
            )
            .all(revId) as Array<Record<string, unknown>>;
          return mapThreadEnvironmentRevision(revRow, rootRows);
        });
      }

      case "list_child_threads": {
        const parentThreadId = String(params["parentThreadId"]);
        const includeArchived = Boolean(params["includeArchived"]);
        const rows = (
          includeArchived
            ? this.#db
                .prepare(
                  "SELECT * FROM threads WHERE parent_thread_id = ? ORDER BY created_at ASC",
                )
                .all(parentThreadId)
            : this.#db
                .prepare(
                  "SELECT * FROM threads WHERE parent_thread_id = ? AND archived_at IS NULL ORDER BY created_at ASC",
                )
                .all(parentThreadId)
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => this.#buildThreadSummary(row));
      }

      case "set_thread_lead": {
        const threadId = String(params["threadId"]);
        const isLead = Boolean(params["isLead"]);
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(threadId) as Record<string, unknown> | undefined;
          if (!existing) {
            throw new Error(`Thread not found: ${threadId}`);
          }
          if (existing["parent_thread_id"] != null) {
            throw new Error("Cannot set lead flag on a child subthread");
          }
          this.#db
            .prepare(
              "UPDATE threads SET is_lead = ?, updated_at = ? WHERE id = ?",
            )
            .run(isLead ? 1 : 0, ts, threadId);
          const updatedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(threadId) as Record<string, unknown>;
          const updatedSummary = this.#buildThreadSummary(updatedRow);
          const event = this.#appendEventInTx({
            threadId,
            kind: "thread_updated",
            payload: {
              thread: updatedSummary,
              reason: "metadata",
            },
            createdAt: ts,
          });
          const refreshedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(threadId) as Record<string, unknown>;
          return {
            thread: this.#buildThreadSummary(refreshedRow),
            event,
          };
        });
      }

      case "set_thread_resolution": {
        const p = params as {
          threadId: string;
          resolutionState: ThreadResolutionState;
          outcome?: Partial<ChildOutcomeSummary> | null;
        };
        const resolutionState = normalizeResolutionState(p.resolutionState);
        if (
          p.resolutionState !== "open" &&
          p.resolutionState !== "resolved" &&
          p.resolutionState !== "reopened"
        ) {
          throw new Error(
            `Invalid resolutionState: ${String(p.resolutionState)}`,
          );
        }
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown> | undefined;
          if (!existing) {
            throw new Error(`Thread not found: ${p.threadId}`);
          }
          const existingOutcome = parseChildOutcomeSummary(
            existing["child_outcome_json"],
            resolutionState,
          );
          let nextOutcomeJson: string | null = null;
          if (p.outcome === null) {
            nextOutcomeJson = null;
          } else if (p.outcome !== undefined) {
            const toStrings = (
              incoming: readonly string[] | undefined,
              fallback: readonly string[],
            ): string[] =>
              Array.isArray(incoming)
                ? incoming.filter((s): s is string => typeof s === "string")
                : [...fallback];
            const nextOutcome: ChildOutcomeSummary = {
              resolutionState,
              summary:
                typeof p.outcome.summary === "string"
                  ? p.outcome.summary
                  : (existingOutcome?.summary ?? ""),
              artifacts: toStrings(
                p.outcome.artifacts,
                existingOutcome?.artifacts ?? [],
              ),
              decisions: toStrings(
                p.outcome.decisions,
                existingOutcome?.decisions ?? [],
              ),
              blockers: toStrings(
                p.outcome.blockers,
                existingOutcome?.blockers ?? [],
              ),
              nextActions: toStrings(
                p.outcome.nextActions,
                existingOutcome?.nextActions ?? [],
              ),
              updatedAt:
                typeof p.outcome.updatedAt === "string" &&
                p.outcome.updatedAt.trim()
                  ? p.outcome.updatedAt
                  : ts,
            };
            nextOutcomeJson = JSON.stringify(nextOutcome);
          } else if (existingOutcome !== null) {
            nextOutcomeJson = JSON.stringify({
              ...existingOutcome,
              resolutionState,
              updatedAt: ts,
            });
          }

          this.#db
            .prepare(
              `UPDATE threads
               SET resolution_state = ?, child_outcome_json = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(resolutionState, nextOutcomeJson, ts, p.threadId);
          const updatedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          const updatedSummary = this.#buildThreadSummary(updatedRow);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "thread_updated",
            payload: {
              thread: updatedSummary,
              reason: "metadata",
            },
            createdAt: ts,
          });
          const refreshedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          return {
            thread: this.#buildThreadSummary(refreshedRow),
            event,
          };
        });
      }

      case "create_or_get_delegation_batch": {
        const p = params as {
          id?: string;
          parentThreadId: string;
          workspaceConnectionId: string;
          memberId: string;
          idempotencyKey: string;
          status?: DelegationBatch["status"];
          maxConcurrency?: number;
          specsHash?: string | null;
          childSpecs: readonly SpawnChildThreadSpec[];
        };
        const ts = nowIso();
        const maxConcurrency =
          typeof p.maxConcurrency === "number" && Number.isFinite(p.maxConcurrency)
            ? Math.max(1, Math.min(4, Math.floor(p.maxConcurrency)))
            : 2;
        const status = normalizeDelegationBatchStatus(p.status ?? "launching");
        const specsHash =
          typeof p.specsHash === "string" && p.specsHash.trim()
            ? p.specsHash.trim()
            : createHash("sha256")
                .update(JSON.stringify(p.childSpecs ?? []), "utf8")
                .digest("hex");
        return this.#withTx(() => {
          const existingRow = this.#db
            .prepare(
              `SELECT * FROM delegation_batches
               WHERE parent_thread_id = ?
                 AND workspace_connection_id = ?
                 AND member_id = ?
                 AND idempotency_key = ?
               LIMIT 1`,
            )
            .get(
              p.parentThreadId,
              p.workspaceConnectionId,
              p.memberId,
              p.idempotencyKey,
            ) as Record<string, unknown> | undefined;
          if (existingRow) {
            const batch = mapDelegationBatch(existingRow);
            const conflict = Boolean(
              batch.specsHash && batch.specsHash !== specsHash,
            );
            return {
              batch,
              existing: true,
              conflict,
            };
          }
          const batchId =
            typeof p.id === "string" && p.id.trim()
              ? p.id.trim()
              : `batch_${randomUUID()}`;
          const initialPerChild: Record<string, DelegationBatchChildStatus> = {};
          for (const spec of p.childSpecs ?? []) {
            initialPerChild[spec.clientRequestId] = { status: "pending" };
          }
          this.#db
            .prepare(
              `INSERT INTO delegation_batches
               (id, parent_thread_id, workspace_connection_id, member_id, idempotency_key, status, max_concurrency, specs_hash, child_specs_json, child_thread_ids_json, per_child_status_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
            )
            .run(
              batchId,
              p.parentThreadId,
              p.workspaceConnectionId,
              p.memberId,
              p.idempotencyKey,
              status,
              maxConcurrency,
              specsHash,
              JSON.stringify(p.childSpecs ?? []),
              JSON.stringify(initialPerChild),
              ts,
              ts,
            );
          const insertedRow = this.#db
            .prepare("SELECT * FROM delegation_batches WHERE id = ?")
            .get(batchId) as Record<string, unknown>;
          return {
            batch: mapDelegationBatch(insertedRow),
            existing: false,
            conflict: false,
          };
        });
      }

      case "update_delegation_batch": {
        const p = params as {
          id: string;
          status?: DelegationBatch["status"];
          childThreadIds?: readonly string[];
          addChildThreadId?: string;
          perChildStatusPatch?: Record<string, DelegationBatchChildStatus>;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM delegation_batches WHERE id = ?")
            .get(p.id) as Record<string, unknown> | undefined;
          if (!existing) {
            throw new Error(`Delegation batch not found: ${p.id}`);
          }
          const nextStatus =
            p.status !== undefined
              ? normalizeDelegationBatchStatus(p.status)
              : normalizeDelegationBatchStatus(existing["status"]);
          let childIds: string[] =
            p.childThreadIds !== undefined
              ? [...p.childThreadIds]
              : safeJsonParse<string[]>(
                  String(existing["child_thread_ids_json"]),
                  [],
                );
          if (p.addChildThreadId && !childIds.includes(p.addChildThreadId)) {
            childIds.push(p.addChildThreadId);
          }
          const currentPerChild = safeJsonParse<
            Record<string, DelegationBatchChildStatus>
          >(String(existing["per_child_status_json"] ?? "{}"), {});
          const mergedPerChild = p.perChildStatusPatch
            ? { ...currentPerChild, ...p.perChildStatusPatch }
            : currentPerChild;

          this.#db
            .prepare(
              `UPDATE delegation_batches
               SET status = ?, child_thread_ids_json = ?, per_child_status_json = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(
              nextStatus,
              JSON.stringify(childIds),
              JSON.stringify(mergedPerChild),
              ts,
              p.id,
            );
          const updatedRow = this.#db
            .prepare("SELECT * FROM delegation_batches WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          return mapDelegationBatch(updatedRow);
        });
      }

      case "list_delegation_batches": {
        const parentThreadId = String(params["parentThreadId"]);
        const rows = this.#db
          .prepare(
            "SELECT * FROM delegation_batches WHERE parent_thread_id = ? ORDER BY created_at ASC",
          )
          .all(parentThreadId) as Array<Record<string, unknown>>;
        return rows.map(mapDelegationBatch);
      }

      case "list_launching_delegation_batches": {
        const rows = this.#db
          .prepare(
            "SELECT * FROM delegation_batches WHERE status = 'launching' ORDER BY created_at ASC",
          )
          .all() as Array<Record<string, unknown>>;
        return rows.map(mapDelegationBatch);
      }

      case "get_grant_epoch": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const row = this.#db
          .prepare(
            "SELECT grant_epoch FROM principal_grant_epochs WHERE workspace_connection_id = ? AND member_id = ?",
          )
          .get(workspaceConnectionId, memberId) as
          | { grant_epoch: number }
          | undefined;
        return { grantEpoch: row ? Number(row.grant_epoch) : 0 };
      }

      case "bump_grant_epoch": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO principal_grant_epochs
               (workspace_connection_id, member_id, grant_epoch, updated_at)
               VALUES (?, ?, 1, ?)
               ON CONFLICT(workspace_connection_id, member_id)
               DO UPDATE SET grant_epoch = principal_grant_epochs.grant_epoch + 1, updated_at = excluded.updated_at`,
            )
            .run(workspaceConnectionId, memberId, ts);
          const row = this.#db
            .prepare(
              "SELECT grant_epoch FROM principal_grant_epochs WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(workspaceConnectionId, memberId) as { grant_epoch: number };
          return { grantEpoch: Number(row.grant_epoch) };
        });
      }

      case "retire_provider_sessions_for_workspace": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : undefined;
        const ts = nowIso();
        return this.#withTx(() => {
          let info;
          if (memberId !== undefined) {
            info = this.#db
              .prepare(
                `UPDATE provider_sessions
                 SET remote_session_id = NULL,
                     status = CASE WHEN status = 'broken' THEN 'broken' ELSE 'closed' END,
                     updated_at = ?
                 WHERE EXISTS (
                   SELECT 1 FROM threads t
                   LEFT JOIN thread_workspaces tw ON tw.thread_id = t.id AND tw.workspace_connection_id = t.workspace_connection_id AND tw.detached_at IS NULL
                   WHERE t.id = provider_sessions.thread_id
                     AND t.workspace_connection_id = ?
                     AND (tw.member_id = ? OR (? = '' AND tw.member_id IS NULL))
                 )
                 AND (remote_session_id IS NOT NULL OR status NOT IN ('closed', 'broken'))`,
              )
              .run(ts, workspaceConnectionId, memberId, memberId);
          } else {
            info = this.#db
              .prepare(
                `UPDATE provider_sessions
                 SET remote_session_id = NULL,
                     status = CASE WHEN status = 'broken' THEN 'broken' ELSE 'closed' END,
                     updated_at = ?
                 WHERE EXISTS (
                   SELECT 1 FROM threads t
                   WHERE t.id = provider_sessions.thread_id
                     AND t.workspace_connection_id = ?
                 )
                 AND (remote_session_id IS NOT NULL OR status NOT IN ('closed', 'broken'))`,
              )
              .run(ts, workspaceConnectionId);
          }
          return { retired: Number(info.changes) };
        });
      }

      case "retire_provider_sessions_for_checkout": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const checkoutId = String(params["checkoutId"]);
        const repositoryId =
          typeof params["repositoryId"] === "string"
            ? params["repositoryId"]
            : "";
        const ts = nowIso();
        return this.#withTx(() => {
          const info = this.#db
            .prepare(
              `UPDATE provider_sessions
               SET remote_session_id = NULL,
                   status = CASE WHEN status = 'broken' THEN 'broken' ELSE 'closed' END,
                   updated_at = ?
               WHERE EXISTS (
                 SELECT 1 FROM threads t
                 LEFT JOIN thread_workspaces tw ON tw.thread_id = t.id AND tw.workspace_connection_id = t.workspace_connection_id AND tw.detached_at IS NULL
                 WHERE t.id = provider_sessions.thread_id
                   AND t.workspace_connection_id = ?
                   AND (tw.member_id = ? OR (? = '' AND tw.member_id IS NULL))
                   AND (
                     (
                       t.active_environment_revision_id IS NOT NULL
                       AND EXISTS (
                         SELECT 1 FROM thread_environment_roots r
                         WHERE r.revision_id = t.active_environment_revision_id
                           AND (
                             r.checkout_id = ?
                             OR (r.checkout_id IS NULL AND ? != '' AND r.repository_id = ?)
                           )
                       )
                     )
                     OR (
                       t.active_environment_revision_id IS NULL
                       AND ? != ''
                       AND t.primary_repository_id = ?
                     )
                   )
               )
               AND (remote_session_id IS NOT NULL OR status NOT IN ('closed', 'broken'))`,
            )
            .run(
              ts,
              workspaceConnectionId,
              memberId,
              memberId,
              checkoutId,
              repositoryId,
              repositoryId,
              repositoryId,
              repositoryId,
            );
          return { retired: Number(info.changes) };
        });
      }

      case "list_principal_grant_pins": {
        const principalKey =
          typeof params["principalKey"] === "string"
            ? params["principalKey"]
            : null;
        const rows = (
          principalKey !== null
            ? this.#db
                .prepare(
                  `SELECT principal_key, grant_path, pinned_real_path, dev, ino, pin_error, updated_at
                   FROM principal_grant_pins
                   WHERE principal_key = ?
                   ORDER BY grant_path ASC`,
                )
                .all(principalKey)
            : this.#db
                .prepare(
                  `SELECT principal_key, grant_path, pinned_real_path, dev, ino, pin_error, updated_at
                   FROM principal_grant_pins
                   ORDER BY principal_key ASC, grant_path ASC`,
                )
                .all()
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          principalKey: String(row["principal_key"]),
          grantPath: String(row["grant_path"]),
          pinnedRealPath: String(row["pinned_real_path"]),
          dev: Number(row["dev"]),
          ino: Number(row["ino"]),
          pinError: row["pin_error"] != null ? String(row["pin_error"]) : null,
          updatedAt: String(row["updated_at"]),
        }));
      }

      case "upsert_principal_grant_pin": {
        const p = params as {
          principalKey: string;
          grantPath: string;
          pinnedRealPath: string;
          dev: number;
          ino: number;
          pinError?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO principal_grant_pins
               (principal_key, grant_path, pinned_real_path, dev, ino, pin_error, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(principal_key, grant_path) DO UPDATE SET
                 pinned_real_path = excluded.pinned_real_path,
                 dev = excluded.dev,
                 ino = excluded.ino,
                 pin_error = excluded.pin_error,
                 updated_at = excluded.updated_at`,
            )
            .run(
              p.principalKey,
              p.grantPath,
              p.pinnedRealPath,
              p.dev,
              p.ino,
              p.pinError ?? null,
              ts,
            );
          return { ok: true as const };
        });
      }

      case "delete_principal_grant_pin": {
        const principalKey = String(params["principalKey"]);
        const grantPath = String(params["grantPath"]);
        return this.#withTx(() => {
          this.#db
            .prepare(
              `DELETE FROM principal_grant_pins
               WHERE principal_key = ? AND grant_path = ?`,
            )
            .run(principalKey, grantPath);
          return { ok: true as const };
        });
      }

      case "get_local_checkout": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const checkoutId = String(params["checkoutId"]);
        const row = this.#db
          .prepare(
            `SELECT * FROM local_repository_checkouts
             WHERE id = ? AND workspace_connection_id = ? AND member_id = ? AND deleted_at IS NULL`,
          )
          .get(checkoutId, workspaceConnectionId, memberId) as
          | Record<string, unknown>
          | undefined;
        return row ? mapLocalRepositoryCheckout(row) : null;
      }

      case "upsert_provider_session": {
        const s = params["session"] as ProviderSession;
        this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO provider_sessions
               (id, thread_id, provider_id, provider_version, remote_session_id, model, effort, config_generation, connection_generation, grant_epoch, capability_profile, environment_kind, cwd, environment_revision_id, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 provider_version = excluded.provider_version,
                 remote_session_id = excluded.remote_session_id,
                 model = excluded.model,
                 effort = excluded.effort,
                 config_generation = excluded.config_generation,
                 connection_generation = excluded.connection_generation,
                 grant_epoch = excluded.grant_epoch,
                 capability_profile = excluded.capability_profile,
                 environment_revision_id = excluded.environment_revision_id,
                 status = excluded.status,
                 updated_at = excluded.updated_at`,
            )
            .run(
              s.id,
              s.threadId,
              s.providerId,
              s.providerVersion,
              s.remoteSessionId,
              s.model,
              s.effort,
              s.configGeneration,
              s.connectionGeneration ?? null,
              s.grantEpoch ?? 0,
              s.capabilityProfile ?? null,
              s.environmentKind,
              s.cwd,
              s.environmentRevisionId ?? null,
              s.status,
              s.createdAt,
              s.updatedAt,
            );
        });
        return s;
      }

      case "list_provider_sessions": {
        const threadId = String(params["threadId"]);
        const rows = this.#db
          .prepare(
            "SELECT * FROM provider_sessions WHERE thread_id = ? ORDER BY created_at ASC",
          )
          .all(threadId) as Array<Record<string, unknown>>;
        return rows.map(mapProviderSession);
      }

      case "peek_head_queued_input": {
        const threadId = String(params["threadId"]);
        const head = this.#db
          .prepare(
            "SELECT * FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1",
          )
          .get(threadId) as Record<string, unknown> | undefined;
        return head ? mapQueuedInput(head) : null;
      }

      case "accept_or_enqueue_turn": {
        const p = params as {
          threadId: string;
          turnId: string;
          userMessageId: string;
          queuedInputIdForEnqueue?: string;
          queuedInputId?: string;
          text: string;
          attachments: ThreadAttachment[];
          providerSessionId: string | null;
          principalKind: string;
          triggerKind: string;
          sourceChildThreadId?: string | null;
          providerId?: string;
          model?: string | null;
          modelOverride?: string | null;
          effort?: string | null;
          providerSpecified?: boolean;
          modelSpecified?: boolean;
          effortSpecified?: boolean;
          executionPolicy?: ExecutionPolicy;
          clientRequestId?: string;
          mode?: "normal" | "drain_queued";
        };
        const ts = nowIso();
        const clientRequestId =
          typeof p.clientRequestId === "string" && p.clientRequestId.trim()
            ? p.clientRequestId.trim()
            : null;
        return this.#withTx(() => {
          const threadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown> | undefined;
          if (!threadRow) {
            throw new Error(`Thread not found: ${p.threadId}`);
          }

          if (clientRequestId) {
            const existingTurn = this.#db
              .prepare(
                "SELECT * FROM turns WHERE thread_id = ? AND client_request_id = ? LIMIT 1",
              )
              .get(p.threadId, clientRequestId) as
              | Record<string, unknown>
              | undefined;
            if (existingTurn) {
              const turn = mapTurn(existingTurn);
              const existingMsg = this.#db
                .prepare(
                  "SELECT * FROM messages WHERE thread_id = ? AND turn_id = ? AND role = 'user' ORDER BY seq ASC LIMIT 1",
                )
                .get(p.threadId, turn.id) as Record<string, unknown> | undefined;
              const existingEv = this.#db
                .prepare(
                  "SELECT * FROM thread_events WHERE thread_id = ? AND turn_id = ? AND kind = 'turn_accepted' ORDER BY seq ASC LIMIT 1",
                )
                .get(p.threadId, turn.id) as Record<string, unknown> | undefined;
              const threadSummary = this.#buildThreadSummary(threadRow);
              const userMessage = existingMsg
                ? mapMessage(existingMsg)
                : {
                    id: `msg-idempotent-${turn.id}`,
                    threadId: p.threadId,
                    turnId: turn.id,
                    role: "user" as const,
                    content: { text: p.text },
                    attachments: p.attachments ?? [],
                    blobPath: null,
                    seq: 0,
                    eventSeq: existingEv ? Number(existingEv["seq"]) : 0,
                    finalized: true,
                    createdAt: turn.startedAt,
                    updatedAt: turn.startedAt,
                  };
              const event = existingEv
                ? mapThreadEvent(existingEv)
                : ({
                    threadId: p.threadId,
                    seq: userMessage.eventSeq ?? threadSummary.lastSeq,
                    eventId: `ev-idempotent-${turn.id}`,
                    turnId: turn.id,
                    providerSessionId: turn.providerSessionId,
                    kind: "turn_accepted",
                    payload: {
                      turnId: turn.id,
                      turnSeq: turn.turnSeq,
                      userMessageId: userMessage.id,
                      text: userMessage.content.text ?? p.text,
                      turn,
                      userMessage,
                      clientRequestId,
                    },
                    createdAt: turn.startedAt,
                  } as unknown as ThreadEvent);
              return {
                queued: false as const,
                idempotentHit: true,
                turn,
                userMessage,
                event,
                updatedThreadEvents: [] as ThreadEvent[],
                thread: threadSummary,
                clientRequestId,
              };
            }

            const existingQueued = this.#db
              .prepare(
                "SELECT * FROM queued_inputs WHERE thread_id = ? AND client_request_id = ? LIMIT 1",
              )
              .get(p.threadId, clientRequestId) as
              | Record<string, unknown>
              | undefined;
            if (existingQueued) {
              const qi = mapQueuedInput(existingQueued);
              const existingEv = this.#db
                .prepare(
                  `SELECT * FROM thread_events
                   WHERE thread_id = ? AND kind = 'queued_input_added'
                     AND json_valid(payload_json)
                     AND json_extract(payload_json, '$.inputId') = ?
                   ORDER BY seq DESC LIMIT 1`,
                )
                .get(p.threadId, qi.id) as Record<string, unknown> | undefined;
              const threadSummary = this.#buildThreadSummary(threadRow);
              const event = existingEv
                ? mapThreadEvent(existingEv)
                : ({
                    threadId: p.threadId,
                    seq: threadSummary.lastSeq,
                    eventId: `ev-idempotent-${qi.id}`,
                    turnId: null,
                    providerSessionId: null,
                    kind: "queued_input_added",
                    payload: {
                      inputId: qi.id,
                      position: qi.position,
                      text: qi.text,
                      queuedInput: qi,
                      clientRequestId,
                    },
                    createdAt: qi.createdAt,
                  } as unknown as ThreadEvent);
              return {
                queued: true as const,
                idempotentHit: true,
                queuedInput: qi,
                event,
                updatedThreadEvents: [] as ThreadEvent[],
                thread: threadSummary,
                clientRequestId,
              };
            }
          }

          const activeTurnRow = this.#db
            .prepare(
              "SELECT id FROM turns WHERE thread_id = ? AND status IN ('accepted','running','waiting_interaction') LIMIT 1",
            )
            .get(p.threadId) as { id: string } | undefined;

          if (activeTurnRow) {
            if (p.mode === "drain_queued") {
              throw new Error(
                `Cannot drain queued input while turn '${activeTurnRow.id}' is active`,
              );
            }
            const qiId = p.queuedInputIdForEnqueue ?? `qi-${randomUUID()}`;
            const posRow = this.#db
              .prepare(
                "SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM queued_inputs WHERE thread_id = ? AND status = 'queued'",
              )
              .get(p.threadId) as { next_pos: number };
            const position = Number(posRow.next_pos);
            const providerSpecified =
              p.providerSpecified ?? p.providerId !== undefined;
            const modelSpecified =
              p.modelSpecified ??
              (p.modelOverride !== undefined || p.model !== undefined);
            const effortSpecified = p.effortSpecified ?? p.effort !== undefined;
            const originatingRevisionId =
              threadRow["active_environment_revision_id"] != null
                ? String(threadRow["active_environment_revision_id"])
                : null;
            this.#db
              .prepare(
                `INSERT INTO queued_inputs
                 (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, provider_specified, model_specified, effort_specified, execution_policy_json, originating_environment_revision_id, trigger_kind, source_child_thread_id, status, client_request_id, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
              )
              .run(
                qiId,
                p.threadId,
                position,
                p.text,
                JSON.stringify(p.attachments ?? []),
                p.modelOverride ?? p.model ?? null,
                p.providerId ?? null,
                p.effort ?? null,
                providerSpecified ? 1 : 0,
                modelSpecified ? 1 : 0,
                effortSpecified ? 1 : 0,
                p.executionPolicy ? JSON.stringify(p.executionPolicy) : null,
                originatingRevisionId,
                p.triggerKind ?? null,
                p.sourceChildThreadId ?? null,
                clientRequestId,
                ts,
                ts,
              );
            this.#db
              .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
              .run(ts, p.threadId);
            const qiRow = this.#db
              .prepare("SELECT * FROM queued_inputs WHERE id = ?")
              .get(qiId) as Record<string, unknown>;
            const queuedInput = mapQueuedInput(qiRow);
            const event = this.#appendEventInTx({
              threadId: p.threadId,
              kind: "queued_input_added",
              payload: {
                inputId: qiId,
                position,
                text: p.text,
                queuedInput,
                ...(clientRequestId ? { clientRequestId } : {}),
              },
              createdAt: ts,
            });
            const updatedThreadRow = this.#db
              .prepare("SELECT * FROM threads WHERE id = ?")
              .get(p.threadId) as Record<string, unknown>;
            return {
              queued: true as const,
              idempotentHit: false,
              queuedInput,
              event,
              updatedThreadEvents: [] as ThreadEvent[],
              thread: this.#buildThreadSummary(updatedThreadRow),
              ...(clientRequestId ? { clientRequestId } : {}),
            };
          }

          let effectiveClientRequestId = clientRequestId;
          const updatedThreadEvents: ThreadEvent[] = [];

          if (p.queuedInputId) {
            const qExisting = this.#db
              .prepare(
                "SELECT * FROM queued_inputs WHERE id = ? AND thread_id = ? AND status = 'queued'",
              )
              .get(p.queuedInputId, p.threadId) as
              | Record<string, unknown>
              | undefined;
            if (!qExisting) {
              throw new Error(
                `Queued input not found or no longer queued: ${p.queuedInputId}`,
              );
            }
            if (
              !effectiveClientRequestId &&
              typeof qExisting["client_request_id"] === "string" &&
              qExisting["client_request_id"].trim()
            ) {
              effectiveClientRequestId = qExisting["client_request_id"].trim();
            }
            this.#db
              .prepare(
                "UPDATE queued_inputs SET status = 'dispatched', updated_at = ? WHERE id = ?",
              )
              .run(ts, p.queuedInputId);
            const dispatchedRow = this.#db
              .prepare("SELECT * FROM queued_inputs WHERE id = ?")
              .get(p.queuedInputId) as Record<string, unknown>;
            const dispatchedQi = mapQueuedInput(dispatchedRow);
            const dispatchedEv = this.#appendEventInTx({
              threadId: p.threadId,
              kind: "queued_input_dispatched",
              payload: {
                inputId: p.queuedInputId,
                queuedInput: dispatchedQi,
              },
              createdAt: ts,
            });
            updatedThreadEvents.push(dispatchedEv);
          }

          const envConfig = safeJsonParse<Record<string, unknown>>(
            String(threadRow["environment_config_json"]),
            {},
          );
          const previousThreadProviderId =
            typeof envConfig["providerId"] === "string"
              ? envConfig["providerId"]
              : null;
          const previousThreadModel =
            typeof envConfig["model"] === "string" ? envConfig["model"] : null;
          const previousThreadEffort =
            typeof envConfig["effort"] === "string" ? envConfig["effort"] : null;

          const effectiveProviderId =
            p.providerId !== undefined ? p.providerId : previousThreadProviderId;
          const providerChanged =
            previousThreadProviderId !== null &&
            effectiveProviderId !== previousThreadProviderId;

          const hasExplicitModel =
            p.modelOverride !== undefined || p.model !== undefined;
          const explicitModel =
            p.modelOverride !== undefined ? p.modelOverride : p.model;
          const effectiveModel = hasExplicitModel
            ? (explicitModel ?? null)
            : providerChanged
              ? null
              : previousThreadModel;

          const hasExplicitEffort = p.effort !== undefined;
          const effectiveEffort = hasExplicitEffort
            ? (p.effort ?? null)
            : providerChanged
              ? null
              : previousThreadEffort;

          const turnSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(turn_seq), 0) + 1 AS next_turn_seq FROM turns WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_turn_seq: number };
          const turnSeq = Number(turnSeqRow.next_turn_seq);

          this.#db
            .prepare(
              `INSERT INTO turns
               (id, thread_id, provider_session_id, turn_seq, status, principal_kind, trigger_kind, provider_id, model, effort, client_request_id, started_at)
               VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.turnId,
              p.threadId,
              p.providerSessionId,
              turnSeq,
              p.principalKind,
              p.triggerKind,
              effectiveProviderId ?? null,
              effectiveModel,
              effectiveEffort,
              effectiveClientRequestId,
              ts,
            );

          let titleUpdated = false;
          let metadataUpdated = false;
          let nextTitle = String(threadRow["title"]);
          if (
            nextTitle === "New thread" &&
            p.principalKind === "human" &&
            p.text.trim().length > 0
          ) {
            const derived = deriveTitleFallback(p.text);
            if (derived && derived !== "New thread") {
              nextTitle = derived;
              titleUpdated = true;
            }
          }

          const nextEnvConfig: Record<string, unknown> = { ...envConfig };
          if (
            effectiveProviderId !== null ||
            Object.prototype.hasOwnProperty.call(envConfig, "providerId")
          ) {
            if (effectiveProviderId !== envConfig["providerId"]) {
              nextEnvConfig["providerId"] = effectiveProviderId;
              metadataUpdated = true;
            }
          }
          if (hasExplicitModel) {
            if (
              effectiveModel !== envConfig["model"] ||
              !Object.prototype.hasOwnProperty.call(envConfig, "model")
            ) {
              nextEnvConfig["model"] = effectiveModel;
              metadataUpdated = true;
            }
          } else if (providerChanged) {
            if (
              envConfig["model"] !== null ||
              !Object.prototype.hasOwnProperty.call(envConfig, "model")
            ) {
              nextEnvConfig["model"] = null;
              metadataUpdated = true;
            }
          } else if (effectiveModel !== (envConfig["model"] ?? null)) {
            nextEnvConfig["model"] = effectiveModel;
            metadataUpdated = true;
          }

          if (hasExplicitEffort) {
            if (
              effectiveEffort !== envConfig["effort"] ||
              !Object.prototype.hasOwnProperty.call(envConfig, "effort")
            ) {
              nextEnvConfig["effort"] = effectiveEffort;
              metadataUpdated = true;
            }
          } else if (providerChanged) {
            if (
              envConfig["effort"] !== null ||
              !Object.prototype.hasOwnProperty.call(envConfig, "effort")
            ) {
              nextEnvConfig["effort"] = null;
              metadataUpdated = true;
            }
          } else if (effectiveEffort !== (envConfig["effort"] ?? null)) {
            nextEnvConfig["effort"] = effectiveEffort;
            metadataUpdated = true;
          }

          this.#db
            .prepare(
              `UPDATE threads
               SET title = ?,
                   environment_config_json = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .run(
              nextTitle,
              JSON.stringify(nextEnvConfig),
              ts,
              p.threadId,
            );

          if (titleUpdated || metadataUpdated) {
            const updatedSummaryRow = this.#db
              .prepare("SELECT * FROM threads WHERE id = ?")
              .get(p.threadId) as Record<string, unknown>;
            const updatedSummary = this.#buildThreadSummary(updatedSummaryRow);
            const updatedEv = this.#appendEventInTx({
              threadId: p.threadId,
              turnId: p.turnId,
              providerSessionId: p.providerSessionId,
              kind: "thread_updated",
              payload: {
                thread: updatedSummary,
                reason: titleUpdated ? "title" : "metadata",
                ...(p.triggerKind ? { triggerKind: p.triggerKind } : {}),
              },
              createdAt: ts,
            });
            updatedThreadEvents.push(updatedEv);
          }

          const msgSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) + 1 AS next_msg_seq FROM messages WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_msg_seq: number };
          const msgSeq = Number(msgSeqRow.next_msg_seq);

          const nextEventSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_seq: number };
          const turnAcceptedEventSeq = Number(nextEventSeqRow.next_seq);

          const spill = spillTextToBlob(this.#blobsDir, p.text);
          const contentJson: ThreadMessageContent = spill.spilled
            ? {
                text: spill.preview,
                preview: spill.preview,
                byteLen: spill.byteLen,
                truncated: true,
              }
            : { text: p.text };

          this.#db
            .prepare(
              `INSERT INTO messages
               (id, thread_id, turn_id, role, content_json, attachments_json, blob_path, seq, event_seq, finalized, created_at, updated_at)
               VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, 1, ?, ?)`,
            )
            .run(
              p.userMessageId,
              p.threadId,
              p.turnId,
              JSON.stringify(contentJson),
              JSON.stringify(p.attachments ?? []),
              spill.blobPath,
              msgSeq,
              turnAcceptedEventSeq,
              ts,
              ts,
            );

          const turnRow = this.#db
            .prepare("SELECT * FROM turns WHERE id = ?")
            .get(p.turnId) as Record<string, unknown>;
          const msgRow = this.#db
            .prepare("SELECT * FROM messages WHERE id = ?")
            .get(p.userMessageId) as Record<string, unknown>;
          const turn = mapTurn(turnRow);
          const userMessage = mapMessage(msgRow);

          const event = this.#appendEventInTx({
            threadId: p.threadId,
            turnId: p.turnId,
            providerSessionId: p.providerSessionId,
            kind: "turn_accepted",
            payload: {
              turnId: p.turnId,
              turnSeq,
              userMessageId: p.userMessageId,
              text: contentJson.text ?? "",
              turn,
              userMessage,
              ...(p.queuedInputId ? { queuedInputId: p.queuedInputId } : {}),
              ...(effectiveClientRequestId
                ? { clientRequestId: effectiveClientRequestId }
                : {}),
            },
            createdAt: ts,
          });

          const finalThreadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;

          return {
            queued: false as const,
            idempotentHit: false,
            turn,
            userMessage,
            event,
            updatedThreadEvents,
            thread: this.#buildThreadSummary(finalThreadRow),
            ...(effectiveClientRequestId
              ? { clientRequestId: effectiveClientRequestId }
              : {}),
          };
        });
      }

      case "accept_turn": {
        const p = params as {
          threadId: string;
          turnId: string;
          userMessageId: string;
          text: string;
          attachments: ThreadAttachment[];
          providerSessionId: string | null;
          principalKind: string;
          triggerKind: string;
          queuedInputId?: string;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const threadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown> | undefined;
          if (!threadRow) {
            throw new Error(`Thread not found: ${p.threadId}`);
          }
          if (p.queuedInputId) {
            this.#db
              .prepare(
                "UPDATE queued_inputs SET status = 'dispatched', updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'queued'",
              )
              .run(ts, p.queuedInputId, p.threadId);
          }

          const turnSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(turn_seq), 0) + 1 AS next_turn_seq FROM turns WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_turn_seq: number };
          const turnSeq = Number(turnSeqRow.next_turn_seq);

          this.#db
            .prepare(
              `INSERT INTO turns
               (id, thread_id, provider_session_id, turn_seq, status, principal_kind, trigger_kind, started_at)
               VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?)`,
            )
            .run(
              p.turnId,
              p.threadId,
              p.providerSessionId,
              turnSeq,
              p.principalKind,
              p.triggerKind,
              ts,
            );

          const msgSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) + 1 AS next_msg_seq FROM messages WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_msg_seq: number };
          const msgSeq = Number(msgSeqRow.next_msg_seq);

          const nextEventSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE thread_id = ?",
            )
            .get(p.threadId) as { next_seq: number };
          const turnAcceptedEventSeq = Number(nextEventSeqRow.next_seq);

          const spill = spillTextToBlob(this.#blobsDir, p.text);
          const contentJson: ThreadMessageContent = spill.spilled
            ? {
                text: spill.preview,
                preview: spill.preview,
                byteLen: spill.byteLen,
                truncated: true,
              }
            : { text: p.text };

          this.#db
            .prepare(
              `INSERT INTO messages
               (id, thread_id, turn_id, role, content_json, attachments_json, blob_path, seq, event_seq, finalized, created_at, updated_at)
               VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, 1, ?, ?)`,
            )
            .run(
              p.userMessageId,
              p.threadId,
              p.turnId,
              JSON.stringify(contentJson),
              JSON.stringify(p.attachments ?? []),
              spill.blobPath,
              msgSeq,
              turnAcceptedEventSeq,
              ts,
              ts,
            );

          this.#db
            .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
            .run(ts, p.threadId);

          const turnRow = this.#db
            .prepare("SELECT * FROM turns WHERE id = ?")
            .get(p.turnId) as Record<string, unknown>;
          const msgRow = this.#db
            .prepare("SELECT * FROM messages WHERE id = ?")
            .get(p.userMessageId) as Record<string, unknown>;
          const turn = mapTurn(turnRow);
          const userMessage = mapMessage(msgRow);

          const event = this.#appendEventInTx({
            threadId: p.threadId,
            turnId: p.turnId,
            providerSessionId: p.providerSessionId,
            kind: "turn_accepted",
            payload: {
              turnId: p.turnId,
              turnSeq,
              userMessageId: p.userMessageId,
              text: contentJson.text ?? "",
              turn,
              userMessage,
              ...(p.queuedInputId ? { queuedInputId: p.queuedInputId } : {}),
            },
            createdAt: ts,
          });

          return {
            turn,
            userMessage,
            event,
          };
        });
      }

      case "update_turn_status": {
        const p = params as {
          turnId: string;
          threadId: string;
          status: TurnStatus;
          providerSessionId?: string | null;
          errorCode?: string | null;
          errorMessage?: string | null;
          rateLimitResetAt?: string | null;
          finishedAt?: string | null;
          assistantMessageId?: string | null;
          eventKind?: string;
          eventPayload?: Record<string, unknown>;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const isTerminal =
            p.status === "completed" ||
            p.status === "interrupted" ||
            p.status === "failed" ||
            p.status === "unknown_outcome";
          const finishedAt =
            p.finishedAt !== undefined ? p.finishedAt : isTerminal ? ts : null;

          this.#db
            .prepare(
              `UPDATE turns SET
                 status = ?,
                 provider_session_id = COALESCE(?, provider_session_id),
                 error_code = COALESCE(?, error_code),
                 error_message = COALESCE(?, error_message),
                 rate_limit_reset_at = COALESCE(?, rate_limit_reset_at),
                 finished_at = COALESCE(?, finished_at)
               WHERE id = ?`,
            )
            .run(
              p.status,
              p.providerSessionId ?? null,
              p.errorCode ?? null,
              p.errorMessage ?? null,
              p.rateLimitResetAt ?? null,
              finishedAt,
              p.turnId,
            );

          this.#db
            .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
            .run(ts, p.threadId);

          const row = this.#db
            .prepare("SELECT * FROM turns WHERE id = ?")
            .get(p.turnId) as Record<string, unknown>;
          const turn = mapTurn(row);

          let event: ThreadEvent | null = null;
          let message: ThreadMessage | undefined;
          if (p.eventKind) {
            if (p.assistantMessageId) {
              const nextSeqRow = this.#db
                .prepare(
                  "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE thread_id = ?",
                )
                .get(p.threadId) as { next_seq: number };
              const nextSeq = Number(nextSeqRow.next_seq);
              this.#db
                .prepare(
                  "UPDATE messages SET event_seq = ? WHERE id = ? AND thread_id = ?",
                )
                .run(nextSeq, p.assistantMessageId, p.threadId);
              const msgRow = this.#db
                .prepare(
                  "SELECT * FROM messages WHERE id = ? AND thread_id = ?",
                )
                .get(p.assistantMessageId, p.threadId) as
                | Record<string, unknown>
                | undefined;
              if (msgRow) {
                message = mapMessage(msgRow);
              }
            }
            const basePayload = p.eventPayload ?? {
              turnId: p.turnId,
              status: p.status,
            };
            event = this.#appendEventInTx({
              threadId: p.threadId,
              turnId: p.turnId,
              providerSessionId: p.providerSessionId ?? null,
              kind: p.eventKind,
              payload: {
                ...basePayload,
                turn,
                ...(message ? { message } : {}),
              },
              createdAt: ts,
            });
          }

          return { turn, event, ...(message ? { message } : {}) };
        });
      }

      case "upsert_message": {
        const p = params as {
          id: string;
          threadId: string;
          turnId: string | null;
          role: MessageRole;
          content: ThreadMessageContent;
          attachments?: ThreadAttachment[];
          eventSeq?: number | null;
          finalized: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT seq, event_seq, created_at FROM messages WHERE id = ?")
            .get(p.id) as
            | { seq: number; event_seq: number | null; created_at: string }
            | undefined;

          const spill = spillLiveOrFinalText(
            this.#blobsDir,
            p.id,
            p.content.text ?? "",
            p.finalized,
          );
          const reasoningStr =
            typeof p.content.reasoning === "string" ? p.content.reasoning : "";
          const reasoningSpill = reasoningStr
            ? spillLiveOrFinalText(
                this.#blobsDir,
                p.id,
                reasoningStr,
                p.finalized,
                "-reasoning",
              )
            : null;
          const cappedBlocks = capBlocksForSpill(
            p.content.blocks,
            spill.spilled,
            Boolean(reasoningSpill?.spilled),
          );

          let storedContent: ThreadMessageContent = {
            ...p.content,
            ...(cappedBlocks !== undefined ? { blocks: cappedBlocks } : {}),
          };
          if (spill.spilled) {
            storedContent = {
              ...storedContent,
              text: spill.preview,
              preview: spill.preview,
              byteLen: spill.byteLen,
              truncated: true,
            };
          }
          if (reasoningSpill?.spilled) {
            storedContent = {
              ...storedContent,
              reasoning: reasoningSpill.preview,
              reasoningPreview: reasoningSpill.preview,
              reasoningByteLen: reasoningSpill.byteLen,
              reasoningTruncated: true,
              ...(reasoningSpill.blobPath
                ? { reasoningBlobPath: reasoningSpill.blobPath }
                : {}),
            };
          }

          if (existing) {
            const nextEventSeq =
              p.eventSeq !== undefined ? p.eventSeq : existing.event_seq;
            this.#db
              .prepare(
                `UPDATE messages SET
                   content_json = ?,
                   attachments_json = ?,
                   blob_path = ?,
                   event_seq = ?,
                   finalized = ?,
                   updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                JSON.stringify(storedContent),
                JSON.stringify(p.attachments ?? []),
                spill.blobPath,
                nextEventSeq ?? null,
                p.finalized ? 1 : 0,
                ts,
                p.id,
              );
          } else {
            const seqRow = this.#db
              .prepare(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE thread_id = ?",
              )
              .get(p.threadId) as { next_seq: number };
            let resolvedEventSeq = p.eventSeq;
            if (resolvedEventSeq === undefined) {
              const maxEvRow = this.#db
                .prepare(
                  "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM thread_events WHERE thread_id = ?",
                )
                .get(p.threadId) as { max_seq: number };
              resolvedEventSeq = Number(maxEvRow.max_seq);
            }
            this.#db
              .prepare(
                `INSERT INTO messages
                 (id, thread_id, turn_id, role, content_json, attachments_json, blob_path, seq, event_seq, finalized, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                p.id,
                p.threadId,
                p.turnId,
                p.role,
                JSON.stringify(storedContent),
                JSON.stringify(p.attachments ?? []),
                spill.blobPath,
                Number(seqRow.next_seq),
                resolvedEventSeq ?? null,
                p.finalized ? 1 : 0,
                ts,
                ts,
              );
          }

          const row = this.#db
            .prepare("SELECT * FROM messages WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          return mapMessage(row);
        });
      }

      case "append_thread_event": {
        const p = params as {
          threadId: string;
          turnId?: string | null;
          providerSessionId?: string | null;
          kind: string;
          payload: Record<string, unknown>;
        };
        return this.#withTx(() => this.#appendEventInTx(p));
      }

      case "list_thread_events_after": {
        const threadId = String(params["threadId"]);
        const afterSeq = Number(params["afterSeq"] ?? 0);
        const rawLimit = Number(params["limit"] ?? DEFAULT_EVENT_PAGE_LIMIT);
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(MAX_EVENT_PAGE_LIMIT, Math.floor(rawLimit)))
          : DEFAULT_EVENT_PAGE_LIMIT;
        const rows = this.#db
          .prepare(
            "SELECT * FROM thread_events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
          )
          .all(threadId, afterSeq, limit + 1) as Array<Record<string, unknown>>;
        const hasMoreByLimit = rows.length > limit;
        const candidateRows = hasMoreByLimit ? rows.slice(0, limit) : rows;
        const events: ThreadEvent[] = [];
        let totalBytes = 0;
        let hitByteCap = false;
        for (let i = 0; i < candidateRows.length; i++) {
          let ev = mapThreadEvent(candidateRows[i]!);
          let evBytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
          if (evBytes > MAX_EVENTS_PAGE_BYTES) {
            if (
              ev.kind === "tool_call" &&
              typeof ev.payload.output === "string"
            ) {
              const spill = spillTextToBlob(this.#blobsDir, ev.payload.output);
              const cappedPayload = {
                ...ev.payload,
                output: spill.preview,
                outputBlobPath: spill.blobPath,
                outputByteLen: spill.byteLen,
                outputTruncated: true,
              };
              ev = { ...ev, payload: cappedPayload } as unknown as ThreadEvent;
              evBytes = Buffer.byteLength(JSON.stringify(ev), "utf8");
            }
            if (evBytes > MAX_EVENTS_PAGE_BYTES) {
              if (i === 0) {
                throw new Error(
                  `PAYLOAD_TOO_LARGE: Thread event seq ${ev.seq} (${evBytes} bytes) exceeds ${MAX_EVENTS_PAGE_BYTES} byte NDJSON cap`,
                );
              }
              hitByteCap = true;
              break;
            }
          }
          if (i > 0 && totalBytes + evBytes > MAX_EVENTS_PAGE_BYTES) {
            hitByteCap = true;
            break;
          }
          totalBytes += evBytes;
          events.push(ev);
        }
        let hasMore = hasMoreByLimit || hitByteCap;
        const minRow = this.#db
          .prepare(
            "SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM thread_events WHERE thread_id = ?",
          )
          .get(threadId) as { min_seq: number | null; max_seq: number | null };
        const minSeq = minRow.min_seq != null ? Number(minRow.min_seq) : 0;
        const maxSeq = minRow.max_seq != null ? Number(minRow.max_seq) : 0;
        const buildEventsResult = () => ({
          events,
          hasMore,
          nextAfterSeq:
            events.length > 0 ? events[events.length - 1]!.seq : afterSeq,
          minSeq,
          maxSeq,
        });
        let pageResult = buildEventsResult();
        while (
          events.length > 1 &&
          Buffer.byteLength(JSON.stringify(pageResult), "utf8") >
            MAX_EVENTS_PAGE_BYTES
        ) {
          events.pop();
          hasMore = true;
          pageResult = buildEventsResult();
        }
        const finalPageBytes = Buffer.byteLength(
          JSON.stringify(pageResult),
          "utf8",
        );
        if (finalPageBytes > MAX_EVENTS_PAGE_BYTES) {
          throw new Error(
            `PAYLOAD_TOO_LARGE: Thread events page (${finalPageBytes} bytes) exceeds ${MAX_EVENTS_PAGE_BYTES} byte NDJSON cap`,
          );
        }
        return pageResult;
      }

      case "create_interaction": {
        const p = params as {
          id: string;
          threadId: string;
          turnId: string | null;
          kind: InteractionKind;
          title: string;
          payload: Record<string, unknown>;
          transitionTurnToWaiting?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO interactions
               (id, thread_id, turn_id, kind, status, title, payload_json, resolution_json, created_at, resolved_at)
               VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?, NULL)`,
            )
            .run(
              p.id,
              p.threadId,
              p.turnId,
              p.kind,
              p.title,
              JSON.stringify(p.payload ?? {}),
              ts,
            );
          if (p.transitionTurnToWaiting && p.turnId) {
            this.#db
              .prepare(
                "UPDATE turns SET status = 'waiting_interaction' WHERE id = ? AND status IN ('accepted','running')",
              )
              .run(p.turnId);
          }
          const row = this.#db
            .prepare("SELECT * FROM interactions WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const interaction = mapInteraction(row);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            turnId: p.turnId,
            kind: "interaction_requested",
            payload: {
              interactionId: p.id,
              kind: p.kind,
              title: p.title,
              payload: p.payload ?? {},
              interaction,
            },
            createdAt: ts,
          });
          return { interaction, event };
        });
      }

      case "resolve_interaction": {
        const p = params as {
          id: string;
          threadId: string;
          status: Exclude<InteractionStatus, "pending">;
          resolution: Record<string, unknown> | null;
          resumeTurnToRunning?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM interactions WHERE id = ? AND thread_id = ?")
            .get(p.id, p.threadId) as Record<string, unknown> | undefined;
          if (!existing) {
            throw new Error(`Interaction not found: ${p.id}`);
          }
          if (existing["status"] !== "pending") {
            throw new Error(
              `Interaction ${p.id} is already ${String(existing["status"])}`,
            );
          }
          this.#db
            .prepare(
              "UPDATE interactions SET status = ?, resolution_json = ?, resolved_at = ? WHERE id = ?",
            )
            .run(
              p.status,
              p.resolution ? JSON.stringify(p.resolution) : null,
              ts,
              p.id,
            );
          const turnId =
            existing["turn_id"] != null ? String(existing["turn_id"]) : null;
          if (p.resumeTurnToRunning && turnId) {
            this.#db
              .prepare(
                "UPDATE turns SET status = 'running' WHERE id = ? AND status = 'waiting_interaction'",
              )
              .run(turnId);
          }
          const row = this.#db
            .prepare("SELECT * FROM interactions WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const interaction = mapInteraction(row);
          const eventKind =
            p.status === "expired"
              ? "interaction_expired"
              : "interaction_resolved";
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            turnId,
            kind: eventKind,
            payload: {
              interactionId: p.id,
              status: p.status,
              resolution: p.resolution,
              interaction,
            },
            createdAt: ts,
          });
          return { interaction, event };
        });
      }

      case "enqueue_input": {
        const p = params as {
          id: string;
          threadId: string;
          text: string;
          attachments?: ThreadAttachment[];
          modelOverride?: string | null;
          providerId?: string | null;
          effort?: string | null;
          providerSpecified?: boolean;
          modelSpecified?: boolean;
          effortSpecified?: boolean;
          executionPolicy?: ExecutionPolicy | null;
          clientRequestId?: string;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const posRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM queued_inputs WHERE thread_id = ? AND status = 'queued'",
            )
            .get(p.threadId) as { next_pos: number };
          const position = Number(posRow.next_pos);
          const providerSpecified =
            p.providerSpecified ?? p.providerId !== undefined;
          const modelSpecified =
            p.modelSpecified ?? p.modelOverride !== undefined;
          const effortSpecified = p.effortSpecified ?? p.effort !== undefined;
          const tRevRow = this.#db
            .prepare("SELECT active_environment_revision_id FROM threads WHERE id = ?")
            .get(p.threadId) as
            | { active_environment_revision_id: string | null }
            | undefined;
          const originatingRevisionId =
            tRevRow?.active_environment_revision_id ?? null;
          this.#db
            .prepare(
              `INSERT INTO queued_inputs
               (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, provider_specified, model_specified, effort_specified, execution_policy_json, originating_environment_revision_id, status, client_request_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
            )
            .run(
              p.id,
              p.threadId,
              position,
              p.text,
              JSON.stringify(p.attachments ?? []),
              p.modelOverride ?? null,
              p.providerId ?? null,
              p.effort ?? null,
              providerSpecified ? 1 : 0,
              modelSpecified ? 1 : 0,
              effortSpecified ? 1 : 0,
              p.executionPolicy ? JSON.stringify(p.executionPolicy) : null,
              originatingRevisionId,
              p.clientRequestId ?? null,
              ts,
              ts,
            );
          const row = this.#db
            .prepare("SELECT * FROM queued_inputs WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const queuedInput = mapQueuedInput(row);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "queued_input_added",
            payload: {
              inputId: p.id,
              position,
              text: p.text,
              queuedInput,
              ...(p.clientRequestId
                ? { clientRequestId: p.clientRequestId }
                : {}),
            },
            createdAt: ts,
          });
          return { queuedInput, event };
        });
      }

      case "edit_queued_input": {
        const p = params as { threadId: string; inputId: string; text: string };
        const ts = nowIso();
        return this.#withTx(() => {
          const res = this.#db
            .prepare(
              "UPDATE queued_inputs SET text = ?, updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'queued'",
            )
            .run(p.text, ts, p.inputId, p.threadId);
          if (res.changes === 0) {
            throw new Error(`Queued input not found or not queued: ${p.inputId}`);
          }
          const row = this.#db
            .prepare("SELECT * FROM queued_inputs WHERE id = ?")
            .get(p.inputId) as Record<string, unknown>;
          const queuedInput = mapQueuedInput(row);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "queued_input_updated",
            payload: { inputId: p.inputId, text: p.text, queuedInput },
            createdAt: ts,
          });
          return { queuedInput, event };
        });
      }

      case "retarget_queued_input": {
        const p = params as { threadId: string; inputId: string };
        const ts = nowIso();
        return this.#withTx(() => {
          const threadRow = this.#db
            .prepare("SELECT active_environment_revision_id FROM threads WHERE id = ?")
            .get(p.threadId) as
            | { active_environment_revision_id: string | null }
            | undefined;
          if (!threadRow) {
            throw new Error(`Thread not found: ${p.threadId}`);
          }
          const targetRevisionId = threadRow.active_environment_revision_id ?? null;
          const res = this.#db
            .prepare(
              "UPDATE queued_inputs SET originating_environment_revision_id = ?, updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'queued'",
            )
            .run(targetRevisionId, ts, p.inputId, p.threadId);
          if (res.changes === 0) {
            throw new Error(`Queued input not found or not queued: ${p.inputId}`);
          }
          const row = this.#db
            .prepare("SELECT * FROM queued_inputs WHERE id = ?")
            .get(p.inputId) as Record<string, unknown>;
          const queuedInput = mapQueuedInput(row);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "queued_input_updated",
            payload: {
              inputId: p.inputId,
              text: queuedInput.text,
              queuedInput,
              retargeted: true,
            },
            createdAt: ts,
          });
          return { queuedInput, event };
        });
      }

      case "reorder_queued_inputs": {
        const p = params as { threadId: string; orderedIds: string[] };
        const ts = nowIso();
        return this.#withTx(() => {
          const existingRows = this.#db
            .prepare(
              "SELECT id FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC",
            )
            .all(p.threadId) as Array<{ id: string }>;
          const existingSet = new Set(existingRows.map((r) => r.id));
          const ordered: string[] = [];
          const seen = new Set<string>();
          for (const id of p.orderedIds) {
            if (existingSet.has(id) && !seen.has(id)) {
              ordered.push(id);
              seen.add(id);
            }
          }
          for (const row of existingRows) {
            if (!seen.has(row.id)) ordered.push(row.id);
          }
          const stmt = this.#db.prepare(
            "UPDATE queued_inputs SET position = ?, updated_at = ? WHERE id = ? AND thread_id = ?",
          );
          for (let i = 0; i < ordered.length; i++) {
            stmt.run(i + 1, ts, ordered[i]!, p.threadId);
          }
          const rows = this.#db
            .prepare(
              "SELECT * FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC",
            )
            .all(p.threadId) as Array<Record<string, unknown>>;
          const queuedInputs = rows.map(mapQueuedInput);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "queued_inputs_reordered",
            payload: { orderedIds: ordered, queuedInputs },
            createdAt: ts,
          });
          return { queuedInputs, event };
        });
      }

      case "cancel_queued_input": {
        const p = params as {
          threadId: string;
          inputId: string;
          reason?: string;
          errorCode?: string;
          errorMessage?: string;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const res = this.#db
            .prepare(
              "UPDATE queued_inputs SET status = 'cancelled', updated_at = ? WHERE id = ? AND thread_id = ? AND status = 'queued'",
            )
            .run(ts, p.inputId, p.threadId);
          if (res.changes === 0) {
            throw new Error(`Queued input not found or not queued: ${p.inputId}`);
          }
          const row = this.#db
            .prepare("SELECT * FROM queued_inputs WHERE id = ?")
            .get(p.inputId) as Record<string, unknown>;
          const queuedInput = mapQueuedInput(row);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "queued_input_cancelled",
            payload: {
              inputId: p.inputId,
              queuedInput,
              ...(p.reason !== undefined ? { reason: p.reason } : {}),
              ...(p.errorCode !== undefined ? { errorCode: p.errorCode } : {}),
              ...(p.errorMessage !== undefined
                ? { errorMessage: p.errorMessage }
                : {}),
            },
            createdAt: ts,
          });
          return { ok: true, event };
        });
      }

      case "pop_head_queued_input": {
        const threadId = String(params["threadId"]);
        const ts = nowIso();
        return this.#withTx(() => {
          const head = this.#db
            .prepare(
              "SELECT * FROM queued_inputs WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1",
            )
            .get(threadId) as Record<string, unknown> | undefined;
          if (!head) return null;
          this.#db
            .prepare(
              "UPDATE queued_inputs SET status = 'dispatched', updated_at = ? WHERE id = ?",
            )
            .run(ts, String(head["id"]));
          const row = this.#db
            .prepare("SELECT * FROM queued_inputs WHERE id = ?")
            .get(String(head["id"])) as Record<string, unknown>;
          const queuedInput = mapQueuedInput(row);
          const event = this.#appendEventInTx({
            threadId,
            kind: "queued_input_dispatched",
            payload: { inputId: String(head["id"]), queuedInput },
            createdAt: ts,
          });
          return { queuedInput, event };
        });
      }

      case "log_tool_intent": {
        const p = params as {
          id: string;
          threadId: string;
          turnId: string;
          workspaceConnectionId: string;
          canonicalAction: string;
          viaTool: string;
          riskTier: string;
          retryKey: string;
          argsHash?: string | null;
          inputSummary: Record<string, unknown>;
          status?: ToolExecutionStatus;
          actorKind?: "user" | "agent";
          agentId?: string | null;
          runId?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO tool_executions
               (id, thread_id, turn_id, workspace_connection_id, canonical_action, via_tool, risk_tier, retry_key, args_hash, input_summary_json, status, receipt_json, error_message, actor_kind, agent_id, run_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.id,
              p.threadId,
              p.turnId,
              p.workspaceConnectionId,
              p.canonicalAction,
              p.viaTool,
              p.riskTier,
              p.retryKey,
              p.argsHash ?? null,
              JSON.stringify(p.inputSummary ?? {}),
              p.status ?? "intent_logged",
              p.actorKind === "agent" ? "agent" : "user",
              p.agentId ?? null,
              p.runId ?? null,
              ts,
              ts,
            );
          const row = this.#db
            .prepare("SELECT * FROM tool_executions WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          return mapToolExecution(row);
        });
      }

      case "update_tool_execution": {
        const p = params as {
          id: string;
          status: ToolExecutionStatus;
          receipt?: Record<string, unknown> | null;
          errorMessage?: string | null;
          propagateToTerminalTurn?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existingRow = this.#db
            .prepare(
              "SELECT retry_key, canonical_action FROM tool_executions WHERE id = ?",
            )
            .get(p.id) as
            | { retry_key: string; canonical_action: string }
            | undefined;
          if (!existingRow) {
            throw new Error(`Tool execution not found: ${p.id}`);
          }

          let receiptToStore: Record<string, unknown> | null | undefined =
            p.receipt;
          if (p.receipt !== undefined && p.receipt !== null) {
            const serialized = JSON.stringify(p.receipt);
            const serializedBytes = Buffer.byteLength(serialized, "utf8");
            const outputString =
              typeof p.receipt["output"] === "string"
                ? p.receipt["output"]
                : null;
            const outputBytes =
              outputString !== null ? Buffer.byteLength(outputString, "utf8") : 0;

            if (
              serializedBytes > BLOB_SPILL_THRESHOLD_BYTES ||
              outputBytes > BLOB_SPILL_THRESHOLD_BYTES
            ) {
              const rawToSpill =
                outputString !== null &&
                outputBytes > BLOB_SPILL_THRESHOLD_BYTES &&
                Object.keys(p.receipt).length === 1
                  ? outputString
                  : serialized;
              const spill = spillTextToBlob(this.#blobsDir, rawToSpill);
              receiptToStore = {
                spilled: true,
                truncated: true,
                blobPath: spill.blobPath,
                byteLen: spill.byteLen,
                preview: spill.preview,
                retryKey: String(existingRow.retry_key),
                canonicalAction: String(existingRow.canonical_action),
              };
            }
          }
          this.#db
            .prepare(
              `UPDATE tool_executions SET
                 status = ?,
                 receipt_json = CASE WHEN ? THEN ? ELSE receipt_json END,
                 error_message = COALESCE(?, error_message),
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              p.status,
              p.receipt !== undefined ? 1 : 0,
              receiptToStore ? JSON.stringify(receiptToStore) : null,
              p.errorMessage ?? null,
              ts,
              p.id,
            );
          const row = this.#db
            .prepare("SELECT * FROM tool_executions WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const toolExecution = mapToolExecution(row);
          const event = this.#appendEventInTx({
            threadId: toolExecution.threadId,
            turnId: toolExecution.turnId,
            kind: "tool_execution",
            payload: { toolExecution },
            createdAt: ts,
          });
          let propagatedTurnEvent: ThreadEvent | null = null;
          let propagatedThread: ThreadSummary | null = null;
          if (p.propagateToTerminalTurn && p.status === "unknown_outcome") {
            const turnRow = this.#db
              .prepare("SELECT * FROM turns WHERE id = ? AND thread_id = ?")
              .get(toolExecution.turnId, toolExecution.threadId) as
              | Record<string, unknown>
              | undefined;
            const currentStatus = turnRow ? String(turnRow["status"]) : null;
            if (
              currentStatus === "completed" ||
              currentStatus === "interrupted" ||
              currentStatus === "failed"
            ) {
              const errMsg =
                p.errorMessage ??
                "Turn ended with an unverified external tool execution after restart";
              this.#db
                .prepare(
                  "UPDATE turns SET status = 'unknown_outcome', error_message = COALESCE(error_message, ?) WHERE id = ?",
                )
                .run(errMsg, toolExecution.turnId);
              this.#db
                .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
                .run(ts, toolExecution.threadId);
              const updatedTurnRow = this.#db
                .prepare("SELECT * FROM turns WHERE id = ?")
                .get(toolExecution.turnId) as Record<string, unknown>;
              const turn = mapTurn(updatedTurnRow);
              propagatedTurnEvent = this.#appendEventInTx({
                threadId: toolExecution.threadId,
                turnId: toolExecution.turnId,
                providerSessionId: turn.providerSessionId,
                kind: "turn_unknown_outcome",
                payload: {
                  turnId: toolExecution.turnId,
                  errorMessage: errMsg,
                  reconciledOnBoot: true,
                  turn,
                },
                createdAt: ts,
              });
              const threadRow = this.#db
                .prepare("SELECT * FROM threads WHERE id = ?")
                .get(toolExecution.threadId) as Record<string, unknown>;
              propagatedThread = this.#buildThreadSummary(threadRow);
            }
          }
          return {
            toolExecution,
            event,
            ...(propagatedTurnEvent ? { propagatedTurnEvent } : {}),
            ...(propagatedThread ? { thread: propagatedThread } : {}),
          };
        });
      }

      case "propagate_unknown_outcome_to_turn": {
        const p = params as {
          threadId: string;
          turnId: string;
          errorMessage?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const turnRow = this.#db
            .prepare("SELECT * FROM turns WHERE id = ? AND thread_id = ?")
            .get(p.turnId, p.threadId) as Record<string, unknown> | undefined;
          if (!turnRow) {
            return { updated: false, event: null, thread: null };
          }
          const currentStatus = String(turnRow["status"]);
          if (
            currentStatus !== "completed" &&
            currentStatus !== "interrupted" &&
            currentStatus !== "failed"
          ) {
            return { updated: false, event: null, thread: null };
          }
          const errMsg =
            p.errorMessage ??
            "Turn ended with an unverified external tool execution after restart";
          this.#db
            .prepare(
              "UPDATE turns SET status = 'unknown_outcome', error_message = COALESCE(error_message, ?) WHERE id = ?",
            )
            .run(errMsg, p.turnId);
          this.#db
            .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
            .run(ts, p.threadId);
          const updatedTurnRow = this.#db
            .prepare("SELECT * FROM turns WHERE id = ?")
            .get(p.turnId) as Record<string, unknown>;
          const turn = mapTurn(updatedTurnRow);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            turnId: p.turnId,
            providerSessionId: turn.providerSessionId,
            kind: "turn_unknown_outcome",
            payload: {
              turnId: p.turnId,
              errorMessage: errMsg,
              reconciledOnBoot: true,
              turn,
            },
            createdAt: ts,
          });
          const threadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          return {
            updated: true,
            event,
            thread: this.#buildThreadSummary(threadRow),
          };
        });
      }

      case "spill_blob": {
        const text = String(params["text"] ?? "");
        return spillTextToBlob(this.#blobsDir, text);
      }

      case "get_thread_workspace_binding": {
        const threadId = String(params["threadId"]);
        const workspaceConnectionId = params["workspaceConnectionId"] as
          | string
          | undefined;
        const row = workspaceConnectionId
          ? (this.#db
              .prepare(
                "SELECT * FROM thread_workspaces WHERE thread_id = ? AND workspace_connection_id = ? AND detached_at IS NULL LIMIT 1",
              )
              .get(threadId, workspaceConnectionId) as
              | Record<string, unknown>
              | undefined)
          : (this.#db
              .prepare(
                "SELECT * FROM thread_workspaces WHERE thread_id = ? AND detached_at IS NULL ORDER BY attached_at DESC LIMIT 1",
              )
              .get(threadId) as Record<string, unknown> | undefined);
        return row ? mapThreadWorkspaceBinding(row) : null;
      }

      case "list_thread_workspace_bindings": {
        const rows = this.#db
          .prepare(
            "SELECT * FROM thread_workspaces WHERE detached_at IS NULL",
          )
          .all() as Array<Record<string, unknown>>;
        return rows.map(mapThreadWorkspaceBinding);
      }

      case "upsert_thread_workspace_binding": {
        const p = params as {
          threadId: string;
          workspaceConnectionId: string;
          alias: string;
          installationId: string;
          memberId: string;
          connectionGeneration: number;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO thread_workspaces
               (thread_id, workspace_connection_id, alias, installation_id, member_id, connection_generation, attached_at, detached_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
               ON CONFLICT(thread_id, workspace_connection_id) DO UPDATE SET
                 alias = excluded.alias,
                 installation_id = excluded.installation_id,
                 member_id = excluded.member_id,
                 connection_generation = excluded.connection_generation,
                 detached_at = NULL`,
            )
            .run(
              p.threadId,
              p.workspaceConnectionId,
              p.alias,
              p.installationId,
              p.memberId,
              p.connectionGeneration,
              ts,
            );
          const row = this.#db
            .prepare(
              "SELECT * FROM thread_workspaces WHERE thread_id = ? AND workspace_connection_id = ?",
            )
            .get(p.threadId, p.workspaceConnectionId) as Record<string, unknown>;
          return mapThreadWorkspaceBinding(row);
        });
      }

      case "list_unreconciled_tool_executions": {
        const rows = this.#db
          .prepare(
            `SELECT te.* FROM tool_executions te
             LEFT JOIN turns t ON t.id = te.turn_id
             WHERE te.status IN ('intent_logged', 'confirmed', 'dispatched')
                OR (te.status = 'unknown_outcome' AND t.status IN ('completed', 'interrupted', 'failed'))
             ORDER BY te.created_at ASC`,
          )
          .all() as Array<Record<string, unknown>>;
        return rows.map(mapToolExecution);
      }

      case "upsert_thread_record": {
        const r = params["record"] as Omit<ThreadRecord, "createdAt"> & {
          createdAt?: string;
        };
        const ts = r.createdAt ?? nowIso();
        const incomingRole = normalizeThreadRecordLinkRole(r.linkRole);
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO thread_records
               (thread_id, workspace_id, module, entity, record_id, label, link_role, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(thread_id, workspace_id, module, entity, record_id)
               DO UPDATE SET
                 label = excluded.label,
                 link_role = CASE
                   WHEN thread_records.link_role = 'primary' THEN 'primary'
                   WHEN excluded.link_role = 'primary' THEN 'primary'
                   WHEN thread_records.link_role = 'linked' THEN 'linked'
                   WHEN excluded.link_role = 'linked' THEN 'linked'
                   ELSE 'referenced'
                 END`,
            )
            .run(
              r.threadId,
              r.workspaceId,
              r.module,
              r.entity,
              r.recordId,
              r.label,
              incomingRole,
              ts,
            );
          const row = this.#db
            .prepare(
              `SELECT * FROM thread_records
               WHERE thread_id = ? AND workspace_id = ? AND module = ? AND entity = ? AND record_id = ?`,
            )
            .get(
              r.threadId,
              r.workspaceId,
              r.module,
              r.entity,
              r.recordId,
            ) as Record<string, unknown>;
          const record = mapThreadRecord(row);
          const event = this.#appendEventInTx({
            threadId: r.threadId,
            kind: "record_attached",
            payload: {
              workspaceId: r.workspaceId,
              module: r.module,
              entity: r.entity,
              recordId: r.recordId,
              label: r.label,
              linkRole: record.linkRole,
              record,
            },
            createdAt: ts,
          });
          return {
            record,
            event,
          };
        });
      }

      case "update_view_state": {
        const p = params as {
          threadId: string;
          draftText?: string;
          lastReadSeq?: number;
          scrollOffset?: number;
          contextRailOpen?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare("SELECT * FROM thread_view_state WHERE thread_id = ?")
            .get(p.threadId) as Record<string, unknown> | undefined;
          const nextDraft =
            p.draftText !== undefined
              ? p.draftText
              : existing
                ? String(existing["draft_text"])
                : "";
          const nextLastRead =
            p.lastReadSeq !== undefined
              ? Math.max(
                  p.lastReadSeq,
                  existing ? Number(existing["last_read_seq"]) : 0,
                )
              : existing
                ? Number(existing["last_read_seq"])
                : 0;
          const nextScroll =
            p.scrollOffset !== undefined && Number.isFinite(Number(p.scrollOffset))
              ? Math.max(0, Math.floor(Number(p.scrollOffset)))
              : existing
                ? Number(existing["scroll_offset"])
                : 0;
          const nextRail =
            p.contextRailOpen !== undefined
              ? p.contextRailOpen
                ? 1
                : 0
              : existing
                ? Number(existing["context_rail_open"])
                : 0;

          this.#db
            .prepare(
              `INSERT INTO thread_view_state
               (thread_id, draft_text, last_read_seq, scroll_offset, context_rail_open, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(thread_id) DO UPDATE SET
                 draft_text = excluded.draft_text,
                 last_read_seq = excluded.last_read_seq,
                 scroll_offset = excluded.scroll_offset,
                 context_rail_open = excluded.context_rail_open,
                 updated_at = excluded.updated_at`,
            )
            .run(p.threadId, nextDraft, nextLastRead, nextScroll, nextRail, ts);

          const row = this.#db
            .prepare("SELECT * FROM thread_view_state WHERE thread_id = ?")
            .get(p.threadId) as Record<string, unknown>;
          return mapViewState(p.threadId, row);
        });
      }

      case "register_child_process": {
        const p = params as {
          pid: number;
          pgid: number | null;
          startedAtMs: number;
          kind: string;
          commandName?: string | null;
          marker?: string | null;
          threadId: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO child_processes
               (pid, pgid, started_at_ms, kind, command_name, marker, thread_id, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
               ON CONFLICT(pid, started_at_ms) DO UPDATE SET
                 pgid = excluded.pgid,
                 kind = excluded.kind,
                 command_name = COALESCE(excluded.command_name, child_processes.command_name),
                 marker = COALESCE(excluded.marker, child_processes.marker),
                 thread_id = excluded.thread_id,
                 status = 'running'`,
            )
            .run(
              p.pid,
              p.pgid,
              p.startedAtMs,
              p.kind,
              p.commandName ?? null,
              p.marker ?? null,
              p.threadId,
              ts,
            );
          return { ok: true };
        });
      }

      case "mark_child_process_status": {
        const p = params as {
          pid: number;
          startedAtMs: number;
          status: "exited" | "reaped";
        };
        return this.#withTx(() => {
          this.#db
            .prepare(
              "UPDATE child_processes SET status = ? WHERE pid = ? AND started_at_ms = ?",
            )
            .run(p.status, p.pid, p.startedAtMs);
          return { ok: true };
        });
      }

      case "list_running_child_processes": {
        const rows = this.#db
          .prepare(
            "SELECT * FROM child_processes WHERE status = 'running' ORDER BY started_at_ms ASC",
          )
          .all() as Array<Record<string, unknown>>;
        return rows.map(
          (row): ChildProcessRecord => ({
            pid: Number(row["pid"]),
            pgid: row["pgid"] != null ? Number(row["pgid"]) : null,
            startedAtMs: Number(row["started_at_ms"]),
            kind: String(row["kind"]),
            commandName:
              row["command_name"] != null ? String(row["command_name"]) : null,
            marker: row["marker"] != null ? String(row["marker"]) : null,
            threadId: row["thread_id"] != null ? String(row["thread_id"]) : null,
            status: String(row["status"]) as ChildProcessRecord["status"],
            createdAt: String(row["created_at"]),
          }),
        );
      }

      case "list_stranded_turns": {
        const turnRows = this.#db
          .prepare(
            `SELECT t.* FROM turns t
             WHERE t.status IN ('accepted','running','waiting_interaction')
               AND NOT (
                 t.status = 'waiting_interaction'
                 AND (
                   EXISTS (
                     SELECT 1 FROM paused_checkpoints pc
                     WHERE pc.thread_id = t.thread_id
                       AND json_valid(pc.checkpoint_json)
                       AND json_extract(pc.checkpoint_json, '$.stepIndex') IS NOT NULL
                       AND t.id = ('turn-' || pc.schedule_run_id || '-s' || json_extract(pc.checkpoint_json, '$.stepIndex'))
                   )
                   OR EXISTS (
                     SELECT 1 FROM interactions i
                     WHERE i.thread_id = t.thread_id
                       AND i.status = 'pending'
                       AND i.kind = 'workspace_approval_link'
                       AND (
                         i.turn_id = t.id
                         OR (
                           json_valid(i.payload_json)
                           AND json_extract(i.payload_json, '$.sourceTurnId') = t.id
                         )
                       )
                   )
                 )
               )
             ORDER BY t.started_at ASC`,
          )
          .all() as Array<Record<string, unknown>>;
        return turnRows.map((row) => {
          const turn = mapTurn(row);
          const pendingInteractions = (
            this.#db
              .prepare(
                "SELECT * FROM interactions WHERE thread_id = ? AND status = 'pending' AND (turn_id = ? OR turn_id IS NULL) AND kind != 'workspace_approval_link' ORDER BY created_at ASC",
              )
              .all(turn.threadId, turn.id) as Array<Record<string, unknown>>
          ).map(mapInteraction);
          const toolExecutions = (
            this.#db
              .prepare("SELECT * FROM tool_executions WHERE turn_id = ? ORDER BY created_at ASC")
              .all(turn.id) as Array<Record<string, unknown>>
          ).map(mapToolExecution);
          return {
            turn,
            pendingInteractions,
            toolExecutions,
          };
        });
      }

      case "upsert_device_execution_grant": {
        const g = params["grant"] as DeviceExecutionGrant;
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO device_execution_grants
               (id, workspace_id, member_id, schedule_id, command_identity, working_dir, environment_id, config_version, status, granted_at, invalidated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 command_identity = excluded.command_identity,
                 working_dir = excluded.working_dir,
                 environment_id = excluded.environment_id,
                 config_version = excluded.config_version,
                 status = excluded.status,
                 invalidated_at = excluded.invalidated_at
               WHERE device_execution_grants.workspace_id = excluded.workspace_id
                 AND device_execution_grants.member_id = excluded.member_id`,
            )
            .run(
              g.id,
              g.workspaceId,
              g.memberId,
              g.scheduleId,
              g.commandIdentity,
              g.workingDir,
              g.environmentId ?? null,
              g.configVersion,
              g.status,
              g.grantedAt,
              g.invalidatedAt,
            );
          const owner = this.#db
            .prepare(
              "SELECT workspace_id, member_id FROM device_execution_grants WHERE id = ?",
            )
            .get(g.id) as
            | { workspace_id?: unknown; member_id?: unknown }
            | undefined;
          if (
            !owner ||
            String(owner.workspace_id) !== g.workspaceId ||
            String(owner.member_id) !== g.memberId
          ) {
            throw new Error(
              `Device execution grant "${g.id}" belongs to a different workspace or member`,
            );
          }
          return g;
        });
      }

      case "replace_device_execution_grants_for_schedule": {
        const p = params as {
          workspaceId: string;
          memberId: string;
          scheduleId: string;
          grants: readonly DeviceExecutionGrant[];
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              "UPDATE device_execution_grants SET status = 'invalidated', invalidated_at = ? WHERE workspace_id = ? AND member_id = ? AND schedule_id = ? AND status = 'active'",
            )
            .run(ts, p.workspaceId, p.memberId, p.scheduleId);
          const stmt = this.#db.prepare(
            `INSERT INTO device_execution_grants
             (id, workspace_id, member_id, schedule_id, command_identity, working_dir, environment_id, config_version, status, granted_at, invalidated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               command_identity = excluded.command_identity,
               working_dir = excluded.working_dir,
               environment_id = excluded.environment_id,
               config_version = excluded.config_version,
               status = excluded.status,
               invalidated_at = excluded.invalidated_at
             WHERE device_execution_grants.workspace_id = excluded.workspace_id
               AND device_execution_grants.member_id = excluded.member_id`,
          );
          const ownerStmt = this.#db.prepare(
            "SELECT workspace_id, member_id FROM device_execution_grants WHERE id = ?",
          );
          for (const g of p.grants) {
            if (g.workspaceId !== p.workspaceId || g.memberId !== p.memberId) {
              throw new Error(
                `Device execution grant "${g.id}" principal does not match replacement target`,
              );
            }
            stmt.run(
              g.id,
              g.workspaceId,
              g.memberId,
              g.scheduleId,
              g.commandIdentity,
              g.workingDir,
              g.environmentId ?? null,
              g.configVersion,
              g.status,
              g.grantedAt,
              g.invalidatedAt,
            );
            const owner = ownerStmt.get(g.id) as
              | { workspace_id?: unknown; member_id?: unknown }
              | undefined;
            if (
              !owner ||
              String(owner.workspace_id) !== p.workspaceId ||
              String(owner.member_id) !== p.memberId
            ) {
              throw new Error(
                `Device execution grant "${g.id}" belongs to a different workspace or member`,
              );
            }
          }
          return p.grants;
        });
      }

      case "invalidate_device_execution_grants": {
        const p = params as {
          workspaceId?: unknown;
          scheduleId?: unknown;
          memberId?: unknown;
        };
        const workspaceId =
          typeof p.workspaceId === "string" ? p.workspaceId.trim() : "";
        const memberId =
          typeof p.memberId === "string" ? p.memberId.trim() : "";
        const scheduleId =
          typeof p.scheduleId === "string" ? p.scheduleId.trim() : "";
        if (!workspaceId || !memberId || !scheduleId) {
          return { invalidated: 0 };
        }
        const ts = nowIso();
        return this.#withTx(() => {
          const res = this.#db
            .prepare(
              "UPDATE device_execution_grants SET status = 'invalidated', invalidated_at = ? WHERE workspace_id = ? AND member_id = ? AND schedule_id = ? AND status = 'active'",
            )
            .run(ts, workspaceId, memberId, scheduleId);
          return { invalidated: res.changes };
        });
      }

      case "invalidate_device_execution_grants_for_schedule_mutation": {
        const p = params as {
          workspaceId?: unknown;
          scheduleId?: unknown;
        };
        const workspaceId =
          typeof p.workspaceId === "string" ? p.workspaceId.trim() : "";
        const scheduleId =
          typeof p.scheduleId === "string" ? p.scheduleId.trim() : "";
        if (!workspaceId || !scheduleId) {
          return { invalidated: 0 };
        }
        const ts = nowIso();
        return this.#withTx(() => {
          const res = this.#db
            .prepare(
              "UPDATE device_execution_grants SET status = 'invalidated', invalidated_at = ? WHERE workspace_id = ? AND schedule_id = ? AND status = 'active'",
            )
            .run(ts, workspaceId, scheduleId);
          return { invalidated: res.changes };
        });
      }

      case "get_active_device_execution_grant":
      case "find_active_device_execution_grant": {
        const p = params as {
          workspaceId: string;
          memberId: string;
          scheduleId: string;
          commandIdentity: string;
          workingDir: string;
          configVersion: string;
        };
        const row = this.#db
          .prepare(
            `SELECT * FROM device_execution_grants
             WHERE workspace_id = ? AND member_id = ? AND schedule_id = ?
               AND command_identity = ? AND config_version = ?
               AND status = 'active'
               AND ((environment_id IS NULL AND working_dir = ?) OR environment_id IS NOT NULL)
             ORDER BY CASE WHEN working_dir = ? THEN 0 ELSE 1 END, granted_at DESC
             LIMIT 1`,
          )
          .get(
            p.workspaceId,
            p.memberId,
            p.scheduleId,
            p.commandIdentity,
            p.configVersion,
            p.workingDir,
            p.workingDir,
          ) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          environmentId:
            row["environment_id"] != null ? String(row["environment_id"]) : null,
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        };
      }

      case "find_active_environment_grant_for_schedule": {
        const p = params as {
          workspaceId: string;
          memberId: string;
          scheduleId: string;
          configVersion?: string;
        };
        const row = (
          p.configVersion !== undefined
            ? this.#db
                .prepare(
                  `SELECT * FROM device_execution_grants
                   WHERE workspace_id = ? AND member_id = ? AND schedule_id = ?
                     AND config_version = ? AND environment_id IS NOT NULL
                     AND status = 'active'
                   ORDER BY granted_at DESC
                   LIMIT 1`,
                )
                .get(p.workspaceId, p.memberId, p.scheduleId, p.configVersion)
            : this.#db
                .prepare(
                  `SELECT * FROM device_execution_grants
                   WHERE workspace_id = ? AND member_id = ? AND schedule_id = ?
                     AND environment_id IS NOT NULL AND status = 'active'
                   ORDER BY granted_at DESC
                   LIMIT 1`,
                )
                .get(p.workspaceId, p.memberId, p.scheduleId)
        ) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          environmentId:
            row["environment_id"] != null ? String(row["environment_id"]) : null,
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        };
      }

      case "find_all_active_schedule_grants_for_config": {
        const p = params as {
          workspaceId?: unknown;
          memberId?: unknown;
          scheduleId?: unknown;
          configVersion?: unknown;
        };
        const workspaceId =
          typeof p.workspaceId === "string" ? p.workspaceId.trim() : "";
        const memberId =
          typeof p.memberId === "string" ? p.memberId.trim() : "";
        const scheduleId =
          typeof p.scheduleId === "string" ? p.scheduleId.trim() : "";
        const configVersion =
          typeof p.configVersion === "string" ? p.configVersion : undefined;
        if (!workspaceId || !memberId || !scheduleId) {
          return [];
        }
        const rows = (
          configVersion !== undefined
            ? this.#db
                .prepare(
                  `SELECT * FROM device_execution_grants
                   WHERE workspace_id = ? AND member_id = ? AND schedule_id = ?
                     AND config_version = ? AND status = 'active'
                   ORDER BY granted_at DESC`,
                )
                .all(workspaceId, memberId, scheduleId, configVersion)
            : this.#db
                .prepare(
                  `SELECT * FROM device_execution_grants
                   WHERE workspace_id = ? AND member_id = ? AND schedule_id = ?
                     AND status = 'active'
                   ORDER BY granted_at DESC`,
                )
                .all(workspaceId, memberId, scheduleId)
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          environmentId:
            row["environment_id"] != null ? String(row["environment_id"]) : null,
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        }));
      }

      case "list_device_execution_grants": {
        const workspaceId =
          typeof params["workspaceId"] === "string"
            ? params["workspaceId"].trim()
            : "";
        const memberId =
          typeof params["memberId"] === "string"
            ? params["memberId"].trim()
            : "";
        if (!workspaceId || !memberId) {
          return [];
        }
        const rows = this.#db
          .prepare(
            "SELECT * FROM device_execution_grants WHERE workspace_id = ? AND member_id = ? ORDER BY granted_at DESC",
          )
          .all(workspaceId, memberId) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          environmentId:
            row["environment_id"] != null ? String(row["environment_id"]) : null,
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        }));
      }

      case "get_device_execution_grant": {
        const grantId = String(params["grantId"]);
        const row = this.#db
          .prepare("SELECT * FROM device_execution_grants WHERE id = ?")
          .get(grantId) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          environmentId:
            row["environment_id"] != null ? String(row["environment_id"]) : null,
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        };
      }

      case "revoke_device_execution_grant": {
        const grantId = String(params["grantId"]);
        const workspaceId =
          typeof params["workspaceId"] === "string"
            ? params["workspaceId"]
            : undefined;
        const memberId =
          typeof params["memberId"] === "string"
            ? params["memberId"]
            : undefined;
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT workspace_id, member_id FROM device_execution_grants WHERE id = ?",
            )
            .get(grantId) as
            | { workspace_id?: unknown; member_id?: unknown }
            | undefined;
          if (!existing) {
            return { ok: false, revoked: false, reason: "not_found" };
          }
          if (
            (workspaceId !== undefined &&
              String(existing.workspace_id) !== workspaceId) ||
            (memberId !== undefined && String(existing.member_id) !== memberId)
          ) {
            return { ok: false, revoked: false, reason: "principal_mismatch" };
          }
          const info =
            workspaceId !== undefined && memberId !== undefined
              ? this.#db
                  .prepare(
                    "UPDATE device_execution_grants SET status = 'revoked', invalidated_at = ? WHERE id = ? AND workspace_id = ? AND member_id = ?",
                  )
                  .run(ts, grantId, workspaceId, memberId)
              : this.#db
                  .prepare(
                    "UPDATE device_execution_grants SET status = 'revoked', invalidated_at = ? WHERE id = ?",
                  )
                  .run(ts, grantId);
          return { ok: info.changes > 0, revoked: info.changes > 0 };
        });
      }

      case "upsert_paused_checkpoint": {
        const c = params["checkpoint"] as PausedCheckpointEntry & {
          threadId?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO paused_checkpoints
               (approval_id, workspace_id, expected_version, schedule_id, schedule_run_id, lease_token, wake_agent_id, thread_id, checkpoint_json, prior_outputs_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(approval_id) DO UPDATE SET
                 expected_version = excluded.expected_version,
                 lease_token = excluded.lease_token,
                 thread_id = excluded.thread_id,
                 checkpoint_json = excluded.checkpoint_json,
                 prior_outputs_json = excluded.prior_outputs_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              c.approvalId,
              c.workspaceId,
              c.expectedVersion,
              c.scheduleId,
              c.scheduleRunId,
              c.leaseToken,
              c.wakeAgentId ?? null,
              c.threadId ?? null,
              JSON.stringify(c.checkpoint),
              JSON.stringify(c.priorOutputs ?? []),
              ts,
            );
          return { ok: true };
        });
      }

      case "delete_paused_checkpoint": {
        const approvalId = String(params["approvalId"]);
        return this.#withTx(() => {
          this.#db
            .prepare("DELETE FROM paused_checkpoints WHERE approval_id = ?")
            .run(approvalId);
          return { ok: true };
        });
      }

      case "list_paused_checkpoints": {
        const rows = this.#db
          .prepare(
            "SELECT * FROM paused_checkpoints ORDER BY updated_at ASC",
          )
          .all() as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          workspaceId: String(row["workspace_id"]),
          approvalId: String(row["approval_id"]),
          expectedVersion: Number(row["expected_version"]),
          scheduleId: String(row["schedule_id"]),
          scheduleRunId: String(row["schedule_run_id"]),
          leaseToken: String(row["lease_token"]),
          wakeAgentId:
            row["wake_agent_id"] != null ? String(row["wake_agent_id"]) : null,
          threadId: row["thread_id"] != null ? String(row["thread_id"]) : null,
          checkpoint: safeJsonParse(String(row["checkpoint_json"]), {}),
          priorOutputs: safeJsonParse<string[]>(
            String(row["prior_outputs_json"]),
            [],
          ),
        }));
      }

      case "list_pending_approval_interactions": {
        const workspaceId = String(params["workspaceId"] ?? "");
        const approvalId = String(params["approvalId"] ?? "");
        if (!workspaceId || !approvalId) return [];
        const rows = this.#db
          .prepare(
            `SELECT * FROM interactions
             WHERE kind = 'workspace_approval_link'
               AND status = 'pending'
               AND json_valid(payload_json)
               AND json_extract(payload_json, '$.workspaceId') = ?
               AND json_extract(payload_json, '$.approvalId') = ?
             ORDER BY created_at ASC`,
          )
          .all(workspaceId, approvalId) as Array<Record<string, unknown>>;
        return rows.map(mapInteraction);
      }

      case "search_threads": {
        const rawQuery = String(params["query"] ?? "");
        const tokens = extractFts5Tokens(rawQuery);
        const ftsQuery = buildFts5PrefixQuery(rawQuery);
        if (!ftsQuery) {
          return [] satisfies ThreadSearchHit[];
        }
        const workspaceConnectionId =
          typeof params["workspaceConnectionId"] === "string" &&
          params["workspaceConnectionId"].trim()
            ? params["workspaceConnectionId"].trim()
            : null;
        const includeArchived = Boolean(params["includeArchived"]);
        const rawLimit = Number(params["limit"] ?? 20);
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
          : 20;
        const candidateLimit = Math.min(300, limit * 3);

        const candidates = new Map<
          string,
          {
            readonly threadRow: Record<string, unknown>;
            readonly matchKind: ThreadSearchMatchKind;
            readonly rawText: string;
            readonly priority: number;
            readonly score: number;
          }
        >();

        const recordCandidate = (
          threadRow: Record<string, unknown>,
          matchKind: ThreadSearchMatchKind,
          rawText: string,
          priority: number,
          score: number,
        ) => {
          const tid = String(threadRow["id"]);
          const existing = candidates.get(tid);
          if (
            !existing ||
            priority < existing.priority ||
            (priority === existing.priority && score < existing.score)
          ) {
            candidates.set(tid, {
              threadRow,
              matchKind,
              rawText,
              priority,
              score,
            });
          }
        };

        const archiveClause = includeArchived ? "" : "AND t.archived_at IS NULL";
        const wsClause = workspaceConnectionId
          ? "AND t.workspace_connection_id = ?"
          : "";
        const filterBindings: Array<string | number> = workspaceConnectionId
          ? [workspaceConnectionId, candidateLimit]
          : [candidateLimit];

        const titleRows = this.#db
          .prepare(
            `SELECT t.*, f.title AS match_text, bm25(threads_fts) AS rank_score
             FROM threads_fts f
             JOIN threads t ON t.id = f.thread_id
             WHERE threads_fts MATCH ?
               ${archiveClause}
               ${wsClause}
             ORDER BY rank_score ASC, t.updated_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, ...filterBindings) as Array<Record<string, unknown>>;
        for (const row of titleRows) {
          recordCandidate(
            row,
            "title",
            String(row["match_text"] ?? row["title"] ?? ""),
            0,
            Number(row["rank_score"] ?? 0),
          );
        }

        const recordRows = this.#db
          .prepare(
            `SELECT t.*, f.label AS match_text, bm25(thread_records_fts) AS rank_score
             FROM thread_records_fts f
             JOIN threads t ON t.id = f.thread_id
             WHERE thread_records_fts MATCH ?
               ${archiveClause}
               ${wsClause}
             ORDER BY rank_score ASC, t.updated_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, ...filterBindings) as Array<Record<string, unknown>>;
        for (const row of recordRows) {
          recordCandidate(
            row,
            "record",
            String(row["match_text"] ?? ""),
            1,
            Number(row["rank_score"] ?? 0),
          );
        }

        const msgRows = this.#db
          .prepare(
            `SELECT t.*, f.body AS match_text, bm25(messages_fts) AS rank_score
             FROM messages_fts f
             JOIN threads t ON t.id = f.thread_id
             WHERE messages_fts MATCH ?
               ${archiveClause}
               ${wsClause}
             ORDER BY rank_score ASC, t.updated_at DESC
             LIMIT ?`,
          )
          .all(ftsQuery, ...filterBindings) as Array<Record<string, unknown>>;
        for (const row of msgRows) {
          recordCandidate(
            row,
            "message",
            String(row["match_text"] ?? ""),
            2,
            Number(row["rank_score"] ?? 0),
          );
        }

        const sorted = Array.from(candidates.values()).sort((a, b) => {
          if (a.priority !== b.priority) return a.priority - b.priority;
          if (a.score !== b.score) return a.score - b.score;
          return String(b.threadRow["updated_at"]).localeCompare(
            String(a.threadRow["updated_at"]),
          );
        });

        return sorted.slice(0, limit).map((item) => ({
          thread: this.#buildThreadSummary(item.threadRow),
          matchKind: item.matchKind,
          snippet: buildPlainSearchSnippet(item.rawText, tokens, 180),
        }));
      }

      case "create_thread_and_accept_turn": {
        const p = params as {
          id: string;
          turnId: string;
          userMessageId: string;
          title?: string;
          workspaceConnectionId: string;
          executionPolicy: ExecutionPolicy;
          environmentKind: string;
          environmentConfig: Record<string, unknown>;
          originKind: string;
          originRef: string | null;
          scheduleId?: string | null;
          scheduleRunId?: string | null;
          agentRunId?: string | null;
          threadKey?: string | null;
          section?: string;
          pinned?: boolean;
          parentThreadId?: string | null;
          primaryRepositoryId?: string | null;
          worktreeBundleId?: string | null;
          environmentSelection?: DraftEnvironmentSelection | null;
          environmentRoots?: readonly ThreadEnvironmentRootInput[];
          linkedRecords?: readonly {
            readonly workspaceId: string;
            readonly module: string;
            readonly entity: string;
            readonly recordId: string;
            readonly label: string;
            readonly linkRole: "primary" | "linked";
          }[];
          connection?: WorkspaceConnection | null;
          memberId?: string;
          draftId?: string;
          clearComposeDraft?: boolean;
          text: string;
          attachments: ThreadAttachment[];
          providerSessionId: string | null;
          principalKind: string;
          triggerKind: string;
          sourceChildThreadId?: string | null;
          providerId?: string;
          model?: string | null;
          effort?: string | null;
          clientRequestId: string;
        };
        const clientRequestId =
          typeof p.clientRequestId === "string" ? p.clientRequestId.trim() : "";
        if (!clientRequestId) {
          throw new Error(
            "create_thread_and_accept_turn requires a non-empty clientRequestId",
          );
        }
        const ts = nowIso();
        const principalMemberId = p.memberId ?? p.connection?.memberId ?? "";
        return this.#withTx(() => {
          const existingThreadRow = this.#db
            .prepare(
              "SELECT * FROM threads WHERE workspace_connection_id = ? AND member_id = ? AND client_request_id = ? LIMIT 1",
            )
            .get(p.workspaceConnectionId, principalMemberId, clientRequestId) as
            | Record<string, unknown>
            | undefined;

          if (existingThreadRow) {
            const existingThreadId = String(existingThreadRow["id"]);
            const existingTurnRow = this.#db
              .prepare(
                "SELECT * FROM turns WHERE thread_id = ? AND (client_request_id = ? OR turn_seq = 1) ORDER BY turn_seq ASC LIMIT 1",
              )
              .get(existingThreadId, clientRequestId) as
              | Record<string, unknown>
              | undefined;
            if (!existingTurnRow) {
              throw new Error(
                `Idempotent thread '${existingThreadId}' is missing initial turn`,
              );
            }
            const turn = mapTurn(existingTurnRow);
            const existingMsgRow = this.#db
              .prepare(
                "SELECT * FROM messages WHERE thread_id = ? AND turn_id = ? AND role = 'user' ORDER BY seq ASC LIMIT 1",
              )
              .get(existingThreadId, turn.id) as
              | Record<string, unknown>
              | undefined;
            const existingCreatedEvRow = this.#db
              .prepare(
                "SELECT * FROM thread_events WHERE thread_id = ? AND kind = 'thread_created' ORDER BY seq ASC LIMIT 1",
              )
              .get(existingThreadId) as Record<string, unknown> | undefined;
            const existingAcceptedEvRow = this.#db
              .prepare(
                "SELECT * FROM thread_events WHERE thread_id = ? AND turn_id = ? AND kind = 'turn_accepted' ORDER BY seq ASC LIMIT 1",
              )
              .get(existingThreadId, turn.id) as
              | Record<string, unknown>
              | undefined;
            const threadSummary = this.#buildThreadSummary(existingThreadRow);
            const userMessage = existingMsgRow
              ? mapMessage(existingMsgRow)
              : {
                  id: `msg-idempotent-${turn.id}`,
                  threadId: existingThreadId,
                  turnId: turn.id,
                  role: "user" as const,
                  content: { text: p.text },
                  attachments: p.attachments ?? [],
                  blobPath: null,
                  seq: 1,
                  eventSeq: existingAcceptedEvRow
                    ? Number(existingAcceptedEvRow["seq"])
                    : 2,
                  finalized: true,
                  createdAt: turn.startedAt,
                  updatedAt: turn.startedAt,
                };
            const threadCreatedEvent = existingCreatedEvRow
              ? mapThreadEvent(existingCreatedEvRow)
              : ({
                  threadId: existingThreadId,
                  seq: 1,
                  eventId: `ev-idempotent-created-${existingThreadId}`,
                  turnId: null,
                  providerSessionId: null,
                  kind: "thread_created",
                  payload: {
                    title: threadSummary.title,
                    workspaceConnectionId: threadSummary.workspaceConnectionId,
                    environmentKind: threadSummary.environmentKind,
                    capabilityProfile:
                      threadSummary.executionPolicy.capabilityProfile,
                    thread: threadSummary,
                  },
                  createdAt: threadSummary.createdAt,
                } as unknown as ThreadEvent);
            const turnAcceptedEvent = existingAcceptedEvRow
              ? mapThreadEvent(existingAcceptedEvRow)
              : ({
                  threadId: existingThreadId,
                  seq: userMessage.eventSeq ?? threadSummary.lastSeq,
                  eventId: `ev-idempotent-accepted-${turn.id}`,
                  turnId: turn.id,
                  providerSessionId: turn.providerSessionId,
                  kind: "turn_accepted",
                  payload: {
                    turnId: turn.id,
                    turnSeq: turn.turnSeq,
                    userMessageId: userMessage.id,
                    text: userMessage.content.text ?? p.text,
                    turn,
                    userMessage,
                    clientRequestId,
                  },
                  createdAt: turn.startedAt,
                } as unknown as ThreadEvent);
            return {
              idempotentHit: true,
              thread: threadSummary,
              turn,
              userMessage,
              event: turnAcceptedEvent,
              threadCreatedEvent,
              turnAcceptedEvent,
              updatedThreadEvents: [] as ThreadEvent[],
            };
          }

          const explicitTitle =
            typeof p.title === "string" ? p.title.trim() : "";
          const finalTitle =
            explicitTitle.length > 0 && explicitTitle !== "New thread"
              ? explicitTitle
              : deriveTitleFallback(p.text);

          const nextEnvConfig: Record<string, unknown> = {
            ...(p.environmentConfig ?? {}),
            ...(p.providerId !== undefined ? { providerId: p.providerId } : {}),
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(p.effort !== undefined ? { effort: p.effort } : {}),
          };
          const turnProviderId =
            p.providerId !== undefined
              ? p.providerId
              : typeof nextEnvConfig["providerId"] === "string"
                ? nextEnvConfig["providerId"]
                : null;
          const turnModel =
            p.model !== undefined
              ? p.model
              : typeof nextEnvConfig["model"] === "string"
                ? nextEnvConfig["model"]
                : null;
          const turnEffort =
            p.effort !== undefined
              ? p.effort
              : typeof nextEnvConfig["effort"] === "string"
                ? nextEnvConfig["effort"]
                : null;
          const envKind = normalizeEnvironmentKind(p.environmentKind);
          const primaryRepositoryId =
            p.primaryRepositoryId !== undefined
              ? p.primaryRepositoryId
              : typeof nextEnvConfig["repositoryId"] === "string" &&
                  nextEnvConfig["repositoryId"].trim()
                ? nextEnvConfig["repositoryId"].trim()
                : null;

          this.#db
            .prepare(
              `INSERT INTO threads
               (id, title, workspace_connection_id, member_id, parent_thread_id, primary_repository_id, archived_at, pinned, section, execution_policy_json, environment_kind, environment_config_json, origin_kind, origin_ref, schedule_id, schedule_run_id, agent_run_id, thread_key, client_request_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.id,
              finalTitle,
              p.workspaceConnectionId,
              principalMemberId,
              p.parentThreadId ?? null,
              primaryRepositoryId,
              p.pinned ? 1 : 0,
              p.section ?? "default",
              JSON.stringify(p.executionPolicy),
              envKind,
              JSON.stringify(nextEnvConfig),
              p.originKind,
              p.originRef ?? null,
              p.scheduleId ?? null,
              p.scheduleRunId ?? null,
              p.agentRunId ?? null,
              p.threadKey ?? null,
              clientRequestId,
              ts,
              ts,
            );

          this.#db
            .prepare(
              `INSERT INTO thread_view_state
               (thread_id, draft_text, last_read_seq, scroll_offset, context_rail_open, updated_at)
               VALUES (?, '', 0, 0, 0, ?)`,
            )
            .run(p.id, ts);

          if (p.connection) {
            this.#db
              .prepare(
                `INSERT INTO thread_workspaces
                 (thread_id, workspace_connection_id, alias, installation_id, member_id, connection_generation, attached_at, detached_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
              )
              .run(
                p.id,
                p.connection.id,
                p.connection.name,
                p.connection.installationId,
                p.connection.memberId,
                p.connection.generation,
                ts,
              );
          }

          const rootsToInsert =
            p.environmentRoots !== undefined
              ? p.environmentRoots
              : this.#deriveDefaultEnvironmentRoots(envKind, nextEnvConfig);
          const envIdForRev =
            typeof nextEnvConfig["environmentId"] === "string" &&
            nextEnvConfig["environmentId"].trim()
              ? nextEnvConfig["environmentId"].trim()
              : null;
          this.#createEnvironmentRevisionInTx({
            threadId: p.id,
            environmentId: envIdForRev,
            environmentKind: envKind,
            capabilityProfile: p.executionPolicy.capabilityProfile,
            localApprovalMode: normalizeLocalApprovalMode(
              p.executionPolicy.localApprovalMode,
            ),
            primaryRepositoryId,
            worktreeBundleId: p.worktreeBundleId ?? null,
            selection: p.environmentSelection ?? null,
            roots: rootsToInsert,
            createdAt: ts,
          });

          const recordEvents: ThreadEvent[] = [];
          if (Array.isArray(p.linkedRecords)) {
            for (const rec of p.linkedRecords) {
              const role = normalizeThreadRecordLinkRole(rec.linkRole);
              this.#db
                .prepare(
                  `INSERT INTO thread_records
                   (thread_id, workspace_id, module, entity, record_id, label, link_role, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(thread_id, workspace_id, module, entity, record_id)
                   DO UPDATE SET
                     label = excluded.label,
                     link_role = CASE
                       WHEN thread_records.link_role = 'primary' THEN 'primary'
                       WHEN excluded.link_role = 'primary' THEN 'primary'
                       WHEN thread_records.link_role = 'linked' THEN 'linked'
                       WHEN excluded.link_role = 'linked' THEN 'linked'
                       ELSE 'referenced'
                     END`,
                )
                .run(
                  p.id,
                  rec.workspaceId,
                  rec.module,
                  rec.entity,
                  rec.recordId,
                  rec.label,
                  role,
                  ts,
                );
              const recRow = this.#db
                .prepare(
                  `SELECT * FROM thread_records
                   WHERE thread_id = ? AND workspace_id = ? AND module = ? AND entity = ? AND record_id = ?`,
                )
                .get(
                  p.id,
                  rec.workspaceId,
                  rec.module,
                  rec.entity,
                  rec.recordId,
                ) as Record<string, unknown>;
              const mappedRec = mapThreadRecord(recRow);
              recordEvents.push(
                this.#appendEventInTx({
                  threadId: p.id,
                  kind: "record_attached",
                  payload: {
                    workspaceId: mappedRec.workspaceId,
                    module: mappedRec.module,
                    entity: mappedRec.entity,
                    recordId: mappedRec.recordId,
                    label: mappedRec.label,
                    linkRole: mappedRec.linkRole,
                    record: mappedRec,
                  },
                  createdAt: ts,
                }),
              );
            }
          }

          const initialThreadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const initialThreadSummary = this.#buildThreadSummary(initialThreadRow);
          const threadCreatedEvent = this.#appendEventInTx({
            threadId: p.id,
            kind: "thread_created",
            payload: {
              title: finalTitle,
              workspaceConnectionId: p.workspaceConnectionId,
              environmentKind: p.environmentKind,
              capabilityProfile: p.executionPolicy.capabilityProfile,
              thread: initialThreadSummary,
            },
            createdAt: ts,
          });

          this.#db
            .prepare(
              `INSERT INTO turns
               (id, thread_id, provider_session_id, turn_seq, status, principal_kind, trigger_kind, provider_id, model, effort, client_request_id, started_at)
               VALUES (?, ?, ?, 1, 'accepted', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.turnId,
              p.id,
              p.providerSessionId,
              p.principalKind,
              p.triggerKind,
              turnProviderId,
              turnModel,
              turnEffort,
              clientRequestId,
              ts,
            );

          const nextEventSeqRow = this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE thread_id = ?",
            )
            .get(p.id) as { next_seq: number };
          const turnAcceptedEventSeq = Number(nextEventSeqRow.next_seq);

          const spill = spillTextToBlob(this.#blobsDir, p.text);
          const contentJson: ThreadMessageContent = spill.spilled
            ? {
                text: spill.preview,
                preview: spill.preview,
                byteLen: spill.byteLen,
                truncated: true,
              }
            : { text: p.text };

          this.#db
            .prepare(
              `INSERT INTO messages
               (id, thread_id, turn_id, role, content_json, attachments_json, blob_path, seq, event_seq, finalized, created_at, updated_at)
               VALUES (?, ?, ?, 'user', ?, ?, ?, 1, ?, 1, ?, ?)`,
            )
            .run(
              p.userMessageId,
              p.id,
              p.turnId,
              JSON.stringify(contentJson),
              JSON.stringify(p.attachments ?? []),
              spill.blobPath,
              turnAcceptedEventSeq,
              ts,
              ts,
            );

          const turnRow = this.#db
            .prepare("SELECT * FROM turns WHERE id = ?")
            .get(p.turnId) as Record<string, unknown>;
          const msgRow = this.#db
            .prepare("SELECT * FROM messages WHERE id = ?")
            .get(p.userMessageId) as Record<string, unknown>;
          const turn = mapTurn(turnRow);
          const userMessage = mapMessage(msgRow);

          const turnAcceptedEvent = this.#appendEventInTx({
            threadId: p.id,
            turnId: p.turnId,
            providerSessionId: p.providerSessionId,
            kind: "turn_accepted",
            payload: {
              turnId: p.turnId,
              turnSeq: 1,
              userMessageId: p.userMessageId,
              text: contentJson.text ?? "",
              turn,
              userMessage,
              clientRequestId,
            },
            createdAt: ts,
          });

          if (p.clearComposeDraft !== false) {
            const draftMemberId = p.memberId ?? p.connection?.memberId ?? "";
            if (typeof p.draftId === "string" && p.draftId.trim()) {
              this.#db
                .prepare(
                  "DELETE FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ? AND draft_id = ?",
                )
                .run(p.workspaceConnectionId, draftMemberId, p.draftId.trim());
            } else {
              this.#db
                .prepare(
                  "DELETE FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
                )
                .run(p.workspaceConnectionId, draftMemberId);
            }
          }

          const finalThreadRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          return {
            idempotentHit: false,
            thread: this.#buildThreadSummary(finalThreadRow),
            turn,
            userMessage,
            event: turnAcceptedEvent,
            threadCreatedEvent,
            turnAcceptedEvent,
            updatedThreadEvents: recordEvents,
          };
        });
      }

      case "find_thread_by_client_request_id": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const clientRequestId = String(params["clientRequestId"] ?? "").trim();
        if (!clientRequestId) return null;
        const row = this.#db
          .prepare(
            "SELECT * FROM threads WHERE workspace_connection_id = ? AND member_id = ? AND client_request_id = ? LIMIT 1",
          )
          .get(workspaceConnectionId, memberId, clientRequestId) as
          | Record<string, unknown>
          | undefined;
        return row ? this.#buildThreadSummary(row) : null;
      }

      case "get_compose_draft": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const connectionGeneration =
          typeof params["connectionGeneration"] === "number"
            ? params["connectionGeneration"]
            : undefined;
        return this.#withTx(() => {
          const row = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;
          if (!row) return null;
          if (
            connectionGeneration !== undefined &&
            Number(row["connection_generation"]) !== connectionGeneration
          ) {
            this.#db
              .prepare(
                "DELETE FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
            return null;
          }
          return mapComposeDraft(row);
        });
      }

      case "set_compose_draft": {
        const p = params as {
          workspaceConnectionId: string;
          memberId?: string;
          connectionGeneration?: number;
          draftId: string;
          text?: string;
          attachments?: ThreadAttachment[];
          providerId?: string | null;
          model?: string | null;
          effort?: string | null;
          environmentKind?: EnvironmentKind;
          folderPath?: string | null;
          useWorktree?: boolean;
          localApprovalMode?: LocalApprovalMode;
          environmentSelection?: DraftEnvironmentSelection | null;
          linkedRecords?: readonly DraftLinkedRecord[] | null;
          fromProjectDefault?: boolean;
        };
        const memberId = p.memberId ?? "";
        const connectionGeneration = p.connectionGeneration ?? 1;
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;
          const sameDraft =
            existing &&
            Number(existing["connection_generation"]) === connectionGeneration &&
            String(existing["draft_id"]) === p.draftId;

          const existingEnvKind = sameDraft
            ? normalizeEnvironmentKind(existing["environment_kind"])
            : "workspace-only";
          const nextEnvKind =
            p.environmentKind !== undefined
              ? normalizeEnvironmentKind(p.environmentKind)
              : existingEnvKind;

          const existingMode = sameDraft
            ? normalizeLocalApprovalMode(existing["local_approval_mode"])
            : "standard";
          const requestedMode =
            p.localApprovalMode !== undefined
              ? normalizeLocalApprovalMode(p.localApprovalMode)
              : existingMode;
          const nextLocalApprovalMode: LocalApprovalMode =
            nextEnvKind === "workspace-only" ? "standard" : requestedMode;

          const nextText =
            p.text !== undefined
              ? p.text
              : sameDraft
                ? String(existing["text"])
                : "";
          const nextAttachmentsJson =
            p.attachments !== undefined
              ? JSON.stringify(p.attachments)
              : sameDraft
                ? String(existing["attachments_json"])
                : "[]";
          const nextProviderId =
            p.providerId !== undefined
              ? p.providerId
              : sameDraft && existing["provider_id"] != null
                ? String(existing["provider_id"])
                : null;
          const nextModel =
            p.model !== undefined
              ? p.model
              : sameDraft && existing["model"] != null
                ? String(existing["model"])
                : null;
          const nextEffort =
            p.effort !== undefined
              ? p.effort
              : sameDraft && existing["effort"] != null
                ? String(existing["effort"])
                : null;
          const nextFolderPath =
            p.folderPath !== undefined
              ? p.folderPath
              : sameDraft && existing["folder_path"] != null
                ? String(existing["folder_path"])
                : null;
          const nextUseWorktree =
            p.useWorktree !== undefined
              ? p.useWorktree
                ? 1
                : 0
              : sameDraft
                ? Number(existing["use_worktree"])
                : 0;
          const nextEnvironmentSelectionJson =
            p.environmentSelection !== undefined
              ? serializeDraftEnvironmentSelection(p.environmentSelection)
              : sameDraft && existing["environment_selection_json"] != null
                ? String(existing["environment_selection_json"])
                : null;
          const nextLinkedRecordsJson =
            p.linkedRecords !== undefined
              ? serializeDraftLinkedRecords(p.linkedRecords)
              : sameDraft && existing["linked_records_json"] != null
                ? String(existing["linked_records_json"])
                : null;
          const nextFromProjectDefault =
            p.fromProjectDefault !== undefined
              ? p.fromProjectDefault
                ? 1
                : 0
              : sameDraft
                ? Number(existing["from_project_default"] ?? 0)
                : 0;

          this.#db
            .prepare(
              `INSERT INTO compose_drafts
               (workspace_connection_id, member_id, connection_generation, draft_id, text, attachments_json, provider_id, model, effort, environment_kind, folder_path, use_worktree, local_approval_mode, environment_selection_json, linked_records_json, from_project_default, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id) DO UPDATE SET
                 connection_generation = excluded.connection_generation,
                 draft_id = excluded.draft_id,
                 text = excluded.text,
                 attachments_json = excluded.attachments_json,
                 provider_id = excluded.provider_id,
                 model = excluded.model,
                 effort = excluded.effort,
                 environment_kind = excluded.environment_kind,
                 folder_path = excluded.folder_path,
                 use_worktree = excluded.use_worktree,
                 local_approval_mode = excluded.local_approval_mode,
                 environment_selection_json = excluded.environment_selection_json,
                 linked_records_json = excluded.linked_records_json,
                 from_project_default = excluded.from_project_default,
                 updated_at = excluded.updated_at`,
            )
            .run(
              p.workspaceConnectionId,
              memberId,
              connectionGeneration,
              p.draftId,
              nextText,
              nextAttachmentsJson,
              nextProviderId,
              nextModel,
              nextEffort,
              nextEnvKind,
              nextFolderPath,
              nextUseWorktree,
              nextLocalApprovalMode,
              nextEnvironmentSelectionJson,
              nextLinkedRecordsJson,
              nextFromProjectDefault,
              ts,
            );

          const updated = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as Record<string, unknown>;
          return mapComposeDraft(updated);
        });
      }

      case "upsert_compose_draft_attachment": {
        const p = params as {
          workspaceConnectionId: string;
          memberId?: string;
          connectionGeneration?: number;
          draftId: string;
          attachment: ThreadAttachment;
        };
        const memberId = p.memberId ?? "";
        const connectionGeneration = p.connectionGeneration ?? 1;
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;

          const reuseExisting =
            existing &&
            Number(existing["connection_generation"]) === connectionGeneration &&
            String(existing["draft_id"]) === p.draftId;
          const existingAttachments = reuseExisting
            ? safeJsonParse<ThreadAttachment[]>(
                String(existing["attachments_json"]),
                [],
              )
            : [];
          const nextAttachments = [
            ...existingAttachments.filter((a) => a.id !== p.attachment.id),
            p.attachment,
          ];

          if (
            existing &&
            Number(existing["connection_generation"]) === connectionGeneration &&
            String(existing["draft_id"]) === p.draftId
          ) {
            this.#db
              .prepare(
                `UPDATE compose_drafts
                 SET attachments_json = ?, updated_at = ?
                 WHERE workspace_connection_id = ? AND member_id = ?`,
              )
              .run(
                JSON.stringify(nextAttachments),
                ts,
                p.workspaceConnectionId,
                memberId,
              );
          } else {
            this.#db
              .prepare(
                `INSERT INTO compose_drafts
                 (workspace_connection_id, member_id, connection_generation, draft_id, text, attachments_json, provider_id, model, effort, environment_kind, folder_path, use_worktree, local_approval_mode, environment_selection_json, linked_records_json, from_project_default, updated_at)
                 VALUES (?, ?, ?, ?, '', ?, NULL, NULL, NULL, 'workspace-only', NULL, 0, 'standard', NULL, NULL, 0, ?)
                 ON CONFLICT(workspace_connection_id, member_id) DO UPDATE SET
                   connection_generation = excluded.connection_generation,
                   draft_id = excluded.draft_id,
                   text = '',
                   attachments_json = excluded.attachments_json,
                   provider_id = NULL,
                   model = NULL,
                   effort = NULL,
                   environment_kind = 'workspace-only',
                   folder_path = NULL,
                   use_worktree = 0,
                   local_approval_mode = 'standard',
                   environment_selection_json = NULL,
                   linked_records_json = NULL,
                   from_project_default = 0,
                   updated_at = excluded.updated_at`,
              )
              .run(
                p.workspaceConnectionId,
                memberId,
                connectionGeneration,
                p.draftId,
                JSON.stringify(nextAttachments),
                ts,
              );
          }

          const updated = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as Record<string, unknown>;
          return mapComposeDraft(updated);
        });
      }

      case "remove_compose_draft_attachment": {
        const p = params as {
          workspaceConnectionId: string;
          memberId?: string;
          draftId?: string;
          attachmentId: string;
        };
        const memberId = p.memberId ?? "";
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;
          if (!existing) return null;
          if (p.draftId && String(existing["draft_id"]) !== p.draftId) {
            return mapComposeDraft(existing);
          }

          const existingAttachments = safeJsonParse<ThreadAttachment[]>(
            String(existing["attachments_json"]),
            [],
          );
          const nextAttachments = existingAttachments.filter(
            (a) => a.id !== p.attachmentId,
          );
          this.#db
            .prepare(
              `UPDATE compose_drafts
               SET attachments_json = ?, updated_at = ?
               WHERE workspace_connection_id = ? AND member_id = ?`,
            )
            .run(
              JSON.stringify(nextAttachments),
              ts,
              p.workspaceConnectionId,
              memberId,
            );
          const updated = this.#db
            .prepare(
              "SELECT * FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as Record<string, unknown>;
          return mapComposeDraft(updated);
        });
      }

      case "clear_compose_draft_for_connection": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string"
            ? params["memberId"]
            : undefined;
        const info =
          memberId !== undefined
            ? this.#db
                .prepare(
                  "DELETE FROM compose_drafts WHERE workspace_connection_id = ? AND member_id = ?",
                )
                .run(workspaceConnectionId, memberId)
            : this.#db
                .prepare(
                  "DELETE FROM compose_drafts WHERE workspace_connection_id = ?",
                )
                .run(workspaceConnectionId);
        return { deleted: Number(info.changes) };
      }

      case "list_active_compose_draft_keys": {
        const workspaceConnectionId =
          typeof params["workspaceConnectionId"] === "string"
            ? params["workspaceConnectionId"]
            : undefined;
        const rows = (
          workspaceConnectionId
            ? this.#db
                .prepare(
                  "SELECT workspace_connection_id, member_id, connection_generation, draft_id, attachments_json FROM compose_drafts WHERE workspace_connection_id = ?",
                )
                .all(workspaceConnectionId)
            : this.#db
                .prepare(
                  "SELECT workspace_connection_id, member_id, connection_generation, draft_id, attachments_json FROM compose_drafts",
                )
                .all()
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          workspaceConnectionId: String(row["workspace_connection_id"]),
          memberId: String(row["member_id"]),
          connectionGeneration: Number(row["connection_generation"]),
          draftId: String(row["draft_id"]),
          attachments: safeJsonParse<ThreadAttachment[]>(
            String(row["attachments_json"]),
            [],
          ),
        }));
      }

      case "get_composer_defaults": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const connectionGeneration =
          typeof params["connectionGeneration"] === "number"
            ? params["connectionGeneration"]
            : undefined;
        return this.#withTx(() => {
          const row = this.#db
            .prepare(
              "SELECT * FROM workspace_composer_defaults WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;
          if (!row) return null;
          if (
            connectionGeneration !== undefined &&
            Number(row["connection_generation"]) !== connectionGeneration
          ) {
            this.#db
              .prepare(
                "DELETE FROM workspace_composer_defaults WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
            return null;
          }
          return mapComposerDefaults(row);
        });
      }

      case "set_composer_defaults": {
        const p = params as {
          workspaceConnectionId: string;
          memberId?: string;
          connectionGeneration?: number;
          providerId?: string | null;
          model?: string | null;
          effort?: string | null;
          environmentKind?: EnvironmentKind;
          folderPath?: string | null;
          preferWorktree?: boolean;
          localApprovalMode?: LocalApprovalMode;
          autoAcceptEditsOptIn?: boolean;
          environmentSelection?: DraftEnvironmentSelection | null;
        };
        const memberId = p.memberId ?? "";
        const connectionGeneration = p.connectionGeneration ?? 1;
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT * FROM workspace_composer_defaults WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as
            | Record<string, unknown>
            | undefined;
          const sameGeneration =
            existing &&
            Number(existing["connection_generation"]) === connectionGeneration;

          const existingEnvKind = sameGeneration
            ? normalizeEnvironmentKind(existing["environment_kind"])
            : "workspace-only";
          const nextEnvKind =
            p.environmentKind !== undefined
              ? normalizeEnvironmentKind(p.environmentKind)
              : existingEnvKind;

          const existingOptIn = sameGeneration
            ? Number(existing["auto_accept_edits_opt_in"]) === 1
            : false;
          const nextAutoAcceptOptIn =
            nextEnvKind === "workspace-only"
              ? false
              : p.autoAcceptEditsOptIn !== undefined
                ? p.autoAcceptEditsOptIn
                : existingOptIn;

          const existingMode = sameGeneration
            ? normalizeLocalApprovalMode(existing["local_approval_mode"])
            : "standard";
          const requestedMode =
            p.localApprovalMode !== undefined
              ? normalizeLocalApprovalMode(p.localApprovalMode)
              : existingMode;
          const nextLocalApprovalMode = clampDefaultApprovalMode(
            nextEnvKind,
            nextAutoAcceptOptIn,
            requestedMode,
          );

          const nextProviderId =
            p.providerId !== undefined
              ? p.providerId
              : sameGeneration && existing["provider_id"] != null
                ? String(existing["provider_id"])
                : null;
          const nextModel =
            p.model !== undefined
              ? p.model
              : sameGeneration && existing["model"] != null
                ? String(existing["model"])
                : null;
          const nextEffort =
            p.effort !== undefined
              ? p.effort
              : sameGeneration && existing["effort"] != null
                ? String(existing["effort"])
                : null;
          const nextFolderPath =
            p.folderPath !== undefined
              ? p.folderPath
              : sameGeneration && existing["folder_path"] != null
                ? String(existing["folder_path"])
                : null;
          const nextPreferWorktree =
            p.preferWorktree !== undefined
              ? p.preferWorktree
                ? 1
                : 0
              : sameGeneration
                ? Number(existing["prefer_worktree"])
                : 0;
          const nextEnvironmentSelectionJson =
            p.environmentSelection !== undefined
              ? serializeDraftEnvironmentSelection(p.environmentSelection)
              : sameGeneration && existing["environment_selection_json"] != null
                ? String(existing["environment_selection_json"])
                : null;

          this.#db
            .prepare(
              `INSERT INTO workspace_composer_defaults
               (workspace_connection_id, member_id, connection_generation, provider_id, model, effort, environment_kind, folder_path, prefer_worktree, local_approval_mode, auto_accept_edits_opt_in, environment_selection_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id) DO UPDATE SET
                 connection_generation = excluded.connection_generation,
                 provider_id = excluded.provider_id,
                 model = excluded.model,
                 effort = excluded.effort,
                 environment_kind = excluded.environment_kind,
                 folder_path = excluded.folder_path,
                 prefer_worktree = excluded.prefer_worktree,
                 local_approval_mode = excluded.local_approval_mode,
                 auto_accept_edits_opt_in = excluded.auto_accept_edits_opt_in,
                 environment_selection_json = excluded.environment_selection_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              p.workspaceConnectionId,
              memberId,
              connectionGeneration,
              nextProviderId,
              nextModel,
              nextEffort,
              nextEnvKind,
              nextFolderPath,
              nextPreferWorktree,
              nextLocalApprovalMode,
              nextAutoAcceptOptIn ? 1 : 0,
              nextEnvironmentSelectionJson,
              ts,
            );

          const updated = this.#db
            .prepare(
              "SELECT * FROM workspace_composer_defaults WHERE workspace_connection_id = ? AND member_id = ?",
            )
            .get(p.workspaceConnectionId, memberId) as Record<string, unknown>;
          return mapComposerDefaults(updated);
        });
      }

      case "clear_composer_defaults_for_connection": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string"
            ? params["memberId"]
            : undefined;
        const info =
          memberId !== undefined
            ? this.#db
                .prepare(
                  "DELETE FROM workspace_composer_defaults WHERE workspace_connection_id = ? AND member_id = ?",
                )
                .run(workspaceConnectionId, memberId)
            : this.#db
                .prepare(
                  "DELETE FROM workspace_composer_defaults WHERE workspace_connection_id = ?",
                )
                .run(workspaceConnectionId);
        return { deleted: Number(info.changes) };
      }

      case "list_empty_legacy_threads": {
        const workspaceConnectionId =
          typeof params["workspaceConnectionId"] === "string"
            ? params["workspaceConnectionId"]
            : undefined;
        const rows = (
          workspaceConnectionId
            ? this.#db
                .prepare(
                  `SELECT t.* FROM threads t
                   WHERE t.workspace_connection_id = ?
                     AND t.parent_thread_id IS NULL
                     AND t.environment_kind = 'workspace-only'
                     AND t.title = 'New thread'
                     AND t.origin_kind = 'user'
                     AND t.archived_at IS NULL
                     AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM queued_inputs WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM interactions WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM thread_records WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM tool_executions WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM provider_sessions WHERE thread_id = t.id)
                   ORDER BY t.created_at ASC`,
                )
                .all(workspaceConnectionId)
            : this.#db
                .prepare(
                  `SELECT t.* FROM threads t
                   WHERE t.parent_thread_id IS NULL
                     AND t.environment_kind = 'workspace-only'
                     AND t.title = 'New thread'
                     AND t.origin_kind = 'user'
                     AND t.archived_at IS NULL
                     AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM queued_inputs WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM interactions WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM thread_records WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM tool_executions WHERE thread_id = t.id)
                     AND NOT EXISTS (SELECT 1 FROM provider_sessions WHERE thread_id = t.id)
                   ORDER BY t.created_at ASC`,
                )
                .all()
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => this.#buildThreadSummary(row));
      }

      case "delete_empty_legacy_thread": {
        const threadId = String(params["threadId"]);
        return this.#withTx(() => {
          const info = this.#db
            .prepare(
              `DELETE FROM threads
               WHERE id = ?
                 AND parent_thread_id IS NULL
                 AND environment_kind = 'workspace-only'
                 AND title = 'New thread'
                 AND origin_kind = 'user'
                 AND archived_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM turns WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM queued_inputs WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM interactions WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM thread_records WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM tool_executions WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM provider_sessions WHERE thread_id = threads.id)
                 AND NOT EXISTS (SELECT 1 FROM thread_view_state WHERE thread_id = threads.id AND TRIM(draft_text) <> '')`,
            )
            .run(threadId);
          return { deleted: Number(info.changes) > 0 };
        });
      }

      case "list_workspace_repositories": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const includeArchived = Boolean(params["includeArchived"]);

        const repoRows = (
          includeArchived
            ? this.#db
                .prepare(
                  "SELECT * FROM workspace_repositories WHERE workspace_connection_id = ? ORDER BY name ASC, created_at ASC",
                )
                .all(workspaceConnectionId)
            : this.#db
                .prepare(
                  "SELECT * FROM workspace_repositories WHERE workspace_connection_id = ? AND archived_at IS NULL ORDER BY name ASC, created_at ASC",
                )
                .all(workspaceConnectionId)
        ) as Array<Record<string, unknown>>;

        const checkoutRows = this.#db
          .prepare(
            `SELECT * FROM local_repository_checkouts
             WHERE workspace_connection_id = ? AND member_id = ? AND deleted_at IS NULL
             ORDER BY is_primary_checkout DESC, created_at ASC`,
          )
          .all(workspaceConnectionId, memberId) as Array<Record<string, unknown>>;

        const checkoutsByRepo = new Map<string, LocalRepositoryCheckout[]>();
        for (const row of checkoutRows) {
          const checkout = mapLocalRepositoryCheckout(row);
          const list = checkoutsByRepo.get(checkout.repositoryId);
          if (list) {
            list.push(checkout);
          } else {
            checkoutsByRepo.set(checkout.repositoryId, [checkout]);
          }
        }

        return repoRows.map((row): WorkspaceRepositoryWithCheckout => {
          const repository = mapWorkspaceRepository(row);
          const checkouts = checkoutsByRepo.get(repository.id) ?? [];
          const activeCheckout =
            checkouts.find(
              (c) => c.validationState === "valid" && c.isPrimaryCheckout,
            ) ??
            checkouts.find((c) => c.validationState === "valid") ??
            null;
          return {
            repository,
            checkouts,
            activeCheckout,
          };
        });
      }

      case "upsert_workspace_repository_and_checkout": {
        const p = params as {
          workspaceConnectionId: string;
          memberId: string;
          repositoryId?: string;
          kind: RepositoryKind;
          name: string;
          shortTag: string;
          normalizedRemoteUrl?: string | null;
          scmHost?: string | null;
          externalRepoFullName?: string | null;
          externalRepoId?: string | null;
          canonicalPath: string;
          grantRef: string;
          isPrimaryCheckout?: boolean;
          validationState?: LocalCheckoutValidationState;
          detectedRemoteUrl?: string | null;
          currentBranch?: string | null;
          headSha?: string | null;
          dirtyFileCount?: number;
          activeWorktreeCount?: number;
          lastInspectedAt?: string | null;
          autoDiscovered?: boolean;
        };
        const ts = nowIso();
        const normalizedRemoteUrl =
          typeof p.normalizedRemoteUrl === "string" &&
          p.normalizedRemoteUrl.trim().length > 0
            ? p.normalizedRemoteUrl.trim()
            : null;
        const kind: RepositoryKind = p.kind === "folder" ? "folder" : "git";
        const validationState = normalizeCheckoutValidationState(
          p.validationState,
        );

        return this.#withTx(() => {
          let existingRepoRow: Record<string, unknown> | undefined;
          if (p.repositoryId) {
            existingRepoRow = this.#db
              .prepare(
                "SELECT * FROM workspace_repositories WHERE id = ? AND workspace_connection_id = ? AND archived_at IS NULL",
              )
              .get(p.repositoryId, p.workspaceConnectionId) as
              | Record<string, unknown>
              | undefined;
            if (!existingRepoRow) {
              throw new Error(
                `Workspace repository not found: ${p.repositoryId}`,
              );
            }
          } else {
            // Match active checkout by exact canonical path first so re-scanning a parent
            // never repoints an existing checkout to a different repository row.
            existingRepoRow = this.#db
              .prepare(
                `SELECT r.* FROM local_repository_checkouts c
                 JOIN workspace_repositories r ON r.id = c.repository_id
                 WHERE c.workspace_connection_id = ?
                   AND c.member_id = ?
                   AND c.canonical_path = ?
                   AND c.deleted_at IS NULL
                   AND r.archived_at IS NULL
                 LIMIT 1`,
              )
              .get(
                p.workspaceConnectionId,
                p.memberId,
                p.canonicalPath,
              ) as Record<string, unknown> | undefined;
            if (!existingRepoRow && normalizedRemoteUrl !== null) {
              existingRepoRow = this.#db
                .prepare(
                  `SELECT * FROM workspace_repositories
                   WHERE workspace_connection_id = ?
                     AND normalized_remote_url = ?
                     AND archived_at IS NULL
                   LIMIT 1`,
                )
                .get(p.workspaceConnectionId, normalizedRemoteUrl) as
                | Record<string, unknown>
                | undefined;
            }
          }

          let repositoryId: string;
          let createdRepository = false;
          if (existingRepoRow) {
            repositoryId = String(existingRepoRow["id"]);
            const wasFolderNowGit =
              String(existingRepoRow["kind"]) === "folder" && kind === "git";
            if (wasFolderNowGit) {
              const conflictRemote =
                normalizedRemoteUrl !== null
                  ? this.#db
                      .prepare(
                        `SELECT id FROM workspace_repositories
                         WHERE workspace_connection_id = ? AND normalized_remote_url = ? AND archived_at IS NULL AND id != ?
                         LIMIT 1`,
                      )
                      .get(
                        p.workspaceConnectionId,
                        normalizedRemoteUrl,
                        repositoryId,
                      )
                  : undefined;
              this.#db
                .prepare(
                  `UPDATE workspace_repositories
                   SET kind = 'git',
                       normalized_remote_url = CASE WHEN ? IS NULL THEN normalized_remote_url ELSE ? END,
                       scm_host = COALESCE(scm_host, ?),
                       external_repo_full_name = COALESCE(external_repo_full_name, ?),
                       external_repo_id = COALESCE(?, external_repo_id),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(
                  conflictRemote ? null : normalizedRemoteUrl,
                  conflictRemote ? null : normalizedRemoteUrl,
                  p.scmHost ?? null,
                  p.externalRepoFullName ?? null,
                  p.externalRepoId ?? null,
                  ts,
                  repositoryId,
                );
            } else {
              this.#db
                .prepare(
                  `UPDATE workspace_repositories
                   SET scm_host = COALESCE(scm_host, ?),
                       external_repo_full_name = COALESCE(external_repo_full_name, ?),
                       external_repo_id = COALESCE(?, external_repo_id),
                       updated_at = ?
                   WHERE id = ?`,
                )
                .run(
                  p.scmHost ?? null,
                  p.externalRepoFullName ?? null,
                  p.externalRepoId ?? null,
                  ts,
                  repositoryId,
                );
            }
          } else {
            repositoryId = `wrep_${randomUUID()}`;
            createdRepository = true;
            this.#db
              .prepare(
                `INSERT INTO workspace_repositories
                 (id, workspace_connection_id, kind, name, short_tag, normalized_remote_url, scm_host, external_repo_full_name, external_repo_id, archived_at, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
              )
              .run(
                repositoryId,
                p.workspaceConnectionId,
                kind,
                p.name,
                p.shortTag,
                normalizedRemoteUrl,
                p.scmHost ?? null,
                p.externalRepoFullName ?? null,
                p.externalRepoId ?? null,
                ts,
                ts,
              );
          }

          const existingCheckoutRow = this.#db
            .prepare(
              `SELECT * FROM local_repository_checkouts
               WHERE workspace_connection_id = ? AND member_id = ? AND canonical_path = ? AND deleted_at IS NULL`,
            )
            .get(p.workspaceConnectionId, p.memberId, p.canonicalPath) as
            | Record<string, unknown>
            | undefined;

          const otherCheckoutsCountRow = this.#db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM local_repository_checkouts
               WHERE repository_id = ? AND workspace_connection_id = ? AND member_id = ? AND canonical_path != ? AND deleted_at IS NULL`,
            )
            .get(
              repositoryId,
              p.workspaceConnectionId,
              p.memberId,
              p.canonicalPath,
            ) as { cnt: number };
          const hasOtherCheckouts = Number(otherCheckoutsCountRow.cnt) > 0;

          const isPrimaryCheckout =
            p.isPrimaryCheckout !== undefined
              ? p.isPrimaryCheckout
              : existingCheckoutRow
                ? Number(existingCheckoutRow["is_primary_checkout"]) === 1 ||
                  !hasOtherCheckouts
                : !hasOtherCheckouts;

          if (isPrimaryCheckout) {
            this.#db
              .prepare(
                `UPDATE local_repository_checkouts
                 SET is_primary_checkout = 0, updated_at = ?
                 WHERE repository_id = ? AND workspace_connection_id = ? AND member_id = ? AND canonical_path != ? AND deleted_at IS NULL`,
              )
              .run(
                ts,
                repositoryId,
                p.workspaceConnectionId,
                p.memberId,
                p.canonicalPath,
              );
          }

          const checkoutId = existingCheckoutRow
            ? String(existingCheckoutRow["id"])
            : `lchk_${randomUUID()}`;
          const createdCheckout = !existingCheckoutRow;

          const autoDiscoveredVal =
            existingCheckoutRow && Number(existingCheckoutRow["auto_discovered"] ?? 0) === 0
              ? 0
              : p.autoDiscovered === true
                ? 1
                : 0;

          this.#db
            .prepare(
              `INSERT INTO local_repository_checkouts
               (id, repository_id, workspace_connection_id, member_id, canonical_path, grant_ref, is_primary_checkout, validation_state, detected_remote_url, current_branch, head_sha, dirty_file_count, active_worktree_count, last_inspected_at, auto_discovered, deleted_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id, canonical_path) WHERE deleted_at IS NULL DO UPDATE SET
                 repository_id = excluded.repository_id,
                 grant_ref = excluded.grant_ref,
                 is_primary_checkout = excluded.is_primary_checkout,
                 validation_state = excluded.validation_state,
                 detected_remote_url = excluded.detected_remote_url,
                 current_branch = excluded.current_branch,
                 head_sha = excluded.head_sha,
                 dirty_file_count = excluded.dirty_file_count,
                 active_worktree_count = excluded.active_worktree_count,
                 last_inspected_at = excluded.last_inspected_at,
                 auto_discovered = CASE WHEN local_repository_checkouts.auto_discovered = 0 THEN 0 ELSE excluded.auto_discovered END,
                 updated_at = excluded.updated_at`,
            )
            .run(
              checkoutId,
              repositoryId,
              p.workspaceConnectionId,
              p.memberId,
              p.canonicalPath,
              p.grantRef,
              isPrimaryCheckout ? 1 : 0,
              validationState,
              p.detectedRemoteUrl ?? null,
              p.currentBranch ?? null,
              p.headSha ?? null,
              p.dirtyFileCount ?? 0,
              p.activeWorktreeCount ?? 0,
              p.lastInspectedAt ?? ts,
              autoDiscoveredVal,
              ts,
              ts,
            );

          const repoRow = this.#db
            .prepare("SELECT * FROM workspace_repositories WHERE id = ?")
            .get(repositoryId) as Record<string, unknown>;
          const checkoutRow = this.#db
            .prepare("SELECT * FROM local_repository_checkouts WHERE id = ?")
            .get(checkoutId) as Record<string, unknown>;

          return {
            repository: mapWorkspaceRepository(repoRow),
            checkout: mapLocalRepositoryCheckout(checkoutRow),
            createdRepository,
            createdCheckout,
          };
        });
      }

      case "update_workspace_repository": {
        const p = params as {
          workspaceConnectionId: string;
          repositoryId: string;
          name?: string;
          shortTag?: string;
          archive?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              "SELECT * FROM workspace_repositories WHERE id = ? AND workspace_connection_id = ?",
            )
            .get(p.repositoryId, p.workspaceConnectionId) as
            | Record<string, unknown>
            | undefined;
          if (!existing) {
            throw new Error(
              `Workspace repository not found: ${p.repositoryId}`,
            );
          }

          const nextName =
            typeof p.name === "string" && p.name.trim().length > 0
              ? p.name.trim()
              : String(existing["name"]);
          const nextShortTag =
            typeof p.shortTag === "string" && p.shortTag.trim().length > 0
              ? p.shortTag.trim()
              : String(existing["short_tag"]);
          const nextArchivedAt =
            p.archive === true
              ? ts
              : p.archive === false
                ? null
                : existing["archived_at"] != null
                  ? String(existing["archived_at"])
                  : null;

          this.#db
            .prepare(
              `UPDATE workspace_repositories
               SET name = ?, short_tag = ?, archived_at = ?, updated_at = ?
               WHERE id = ? AND workspace_connection_id = ?`,
            )
            .run(
              nextName,
              nextShortTag,
              nextArchivedAt,
              ts,
              p.repositoryId,
              p.workspaceConnectionId,
            );

          if (p.archive === true) {
            this.#db
              .prepare(
                `DELETE FROM project_default_environments
                 WHERE workspace_connection_id = ? AND environment_id = ?`,
              )
              .run(p.workspaceConnectionId, `repo:${p.repositoryId}`);
          }

          const updated = this.#db
            .prepare("SELECT * FROM workspace_repositories WHERE id = ?")
            .get(p.repositoryId) as Record<string, unknown>;
          return mapWorkspaceRepository(updated);
        });
      }

      case "remove_local_checkout": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string" ? params["memberId"] : "";
        const checkoutId = String(params["checkoutId"]);
        const ts = nowIso();
        return this.#withTx(() => {
          const info = this.#db
            .prepare(
              `UPDATE local_repository_checkouts
               SET deleted_at = ?, updated_at = ?
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ? AND deleted_at IS NULL`,
            )
            .run(ts, ts, checkoutId, workspaceConnectionId, memberId);
          return { ok: true as const, deleted: Number(info.changes) > 0 };
        });
      }

      case "update_local_checkout_validation": {
        const p = params as {
          workspaceConnectionId: string;
          memberId: string;
          checkoutId: string;
          validationState: LocalCheckoutValidationState;
          detectedRemoteUrl?: string | null;
          currentBranch?: string | null;
          headSha?: string | null;
          dirtyFileCount?: number;
          activeWorktreeCount?: number;
          lastInspectedAt?: string | null;
        };
        const ts = nowIso();
        const validationState = normalizeCheckoutValidationState(
          p.validationState,
        );
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              `SELECT * FROM local_repository_checkouts
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ? AND deleted_at IS NULL`,
            )
            .get(p.checkoutId, p.workspaceConnectionId, p.memberId) as
            | Record<string, unknown>
            | undefined;
          if (!existing) {
            return null;
          }

          this.#db
            .prepare(
              `UPDATE local_repository_checkouts
               SET validation_state = ?,
                   detected_remote_url = ?,
                   current_branch = ?,
                   head_sha = ?,
                   dirty_file_count = ?,
                   active_worktree_count = ?,
                   last_inspected_at = ?,
                   updated_at = ?
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
            )
            .run(
              validationState,
              p.detectedRemoteUrl !== undefined
                ? p.detectedRemoteUrl
                : existing["detected_remote_url"] != null
                  ? String(existing["detected_remote_url"])
                  : null,
              p.currentBranch !== undefined
                ? p.currentBranch
                : existing["current_branch"] != null
                  ? String(existing["current_branch"])
                  : null,
              p.headSha !== undefined
                ? p.headSha
                : existing["head_sha"] != null
                  ? String(existing["head_sha"])
                  : null,
              p.dirtyFileCount !== undefined
                ? p.dirtyFileCount
                : Number(existing["dirty_file_count"] ?? 0),
              p.activeWorktreeCount !== undefined
                ? p.activeWorktreeCount
                : Number(existing["active_worktree_count"] ?? 0),
              p.lastInspectedAt !== undefined
                ? p.lastInspectedAt
                : ts,
              ts,
              p.checkoutId,
              p.workspaceConnectionId,
              p.memberId,
            );

          const updated = this.#db
            .prepare("SELECT * FROM local_repository_checkouts WHERE id = ?")
            .get(p.checkoutId) as Record<string, unknown>;
          return mapLocalRepositoryCheckout(updated);
        });
      }

      case "list_workspace_environments": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const includeArchived = Boolean(params["includeArchived"]);
        const rows = (
          includeArchived
            ? this.#db
                .prepare(
                  `SELECT * FROM workspace_environments
                   WHERE workspace_connection_id = ? AND member_id = ?
                   ORDER BY created_at ASC, name ASC`,
                )
                .all(workspaceConnectionId, memberId)
            : this.#db
                .prepare(
                  `SELECT * FROM workspace_environments
                   WHERE workspace_connection_id = ? AND member_id = ? AND archived_at IS NULL
                   ORDER BY created_at ASC, name ASC`,
                )
                .all(workspaceConnectionId, memberId)
        ) as Array<Record<string, unknown>>;
        return rows.map(mapWorkspaceEnvironment);
      }

      case "get_workspace_environment": {
        const environmentId = String(params["environmentId"]);
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const row = this.#db
          .prepare(
            `SELECT * FROM workspace_environments
             WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
          )
          .get(environmentId, workspaceConnectionId, memberId) as
          | Record<string, unknown>
          | undefined;
        return row ? mapWorkspaceEnvironment(row) : null;
      }

      case "create_workspace_environment": {
        const p = params as {
          readonly id?: string;
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly name: string;
          readonly description?: string | null;
          readonly runtimeKind: EnvironmentRuntimeKind;
          readonly primaryRepositoryId?: string | null;
          readonly writableRepositoryIds?: readonly string[];
          readonly referenceRepositoryIds?: readonly string[];
          readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
          readonly maxLocalApprovalMode?: LocalApprovalMode;
          readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
        };
        const ts = nowIso();
        const id = p.id ?? `env_${randomUUID()}`;
        const defaultMode: "standard" | "accept-edits" =
          p.defaultLocalApprovalMode === "accept-edits"
            ? "accept-edits"
            : "standard";
        const maxMode: LocalApprovalMode = normalizeLocalApprovalMode(
          p.maxLocalApprovalMode ?? "accept-edits",
        );
        const writableIds =
          p.writableRepositoryIds !== undefined
            ? Array.from(
                new Set(
                  p.writableRepositoryIds.filter(
                    (v): v is string => typeof v === "string" && v.length > 0,
                  ),
                ),
              )
            : p.primaryRepositoryId
              ? [p.primaryRepositoryId]
              : [];
        const primaryId =
          p.primaryRepositoryId !== undefined
            ? p.primaryRepositoryId
            : (writableIds[0] ?? null);
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO workspace_environments (
                 id, workspace_connection_id, member_id, name, description,
                 runtime_kind, primary_repository_id, writable_repository_ids_json,
                 reference_repository_ids_json,
                 default_local_approval_mode, max_local_approval_mode,
                 workspace_authority_json, archived_at, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            )
            .run(
              id,
              p.workspaceConnectionId,
              p.memberId,
              p.name,
              p.description ?? null,
              p.runtimeKind,
              primaryId,
              JSON.stringify(writableIds),
              JSON.stringify([...(p.referenceRepositoryIds ?? [])]),
              defaultMode,
              maxMode,
              p.workspaceAuthorityOverride
                ? JSON.stringify(p.workspaceAuthorityOverride)
                : null,
              ts,
              ts,
            );
          const row = this.#db
            .prepare("SELECT * FROM workspace_environments WHERE id = ?")
            .get(id) as Record<string, unknown>;
          return mapWorkspaceEnvironment(row);
        });
      }

      case "update_workspace_environment": {
        const p = params as {
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly environmentId: string;
          readonly name?: string;
          readonly description?: string | null;
          readonly runtimeKind?: EnvironmentRuntimeKind;
          readonly primaryRepositoryId?: string | null;
          readonly writableRepositoryIds?: readonly string[];
          readonly referenceRepositoryIds?: readonly string[];
          readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
          readonly maxLocalApprovalMode?: LocalApprovalMode;
          readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              `SELECT * FROM workspace_environments
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
            )
            .get(p.environmentId, p.workspaceConnectionId, p.memberId) as
            | Record<string, unknown>
            | undefined;
          if (!existing) {
            return null;
          }
          const current = mapWorkspaceEnvironment(existing);
          const nextName = p.name !== undefined ? p.name : current.name;
          const nextDesc =
            p.description !== undefined ? p.description : current.description;
          const nextRuntime =
            p.runtimeKind !== undefined ? p.runtimeKind : current.runtimeKind;
          let nextWritable: string[];
          let nextPrimary: string | null;
          if (p.writableRepositoryIds !== undefined) {
            nextWritable = Array.from(
              new Set(
                p.writableRepositoryIds.filter(
                  (v): v is string => typeof v === "string" && v.length > 0,
                ),
              ),
            );
            nextPrimary =
              p.primaryRepositoryId !== undefined
                ? p.primaryRepositoryId
                : nextWritable[0] ?? null;
          } else if (p.primaryRepositoryId !== undefined) {
            nextPrimary = p.primaryRepositoryId;
            nextWritable = nextPrimary ? [nextPrimary] : [];
          } else {
            nextPrimary = current.primaryRepositoryId;
            nextWritable = [...(current.writableRepositoryIds ?? (current.primaryRepositoryId ? [current.primaryRepositoryId] : []))];
          }
          const nextRefs =
            p.referenceRepositoryIds !== undefined
              ? [...p.referenceRepositoryIds]
              : [...current.referenceRepositoryIds];
          const nextDefault: "standard" | "accept-edits" =
            p.defaultLocalApprovalMode !== undefined
              ? p.defaultLocalApprovalMode === "accept-edits"
                ? "accept-edits"
                : "standard"
              : current.defaultLocalApprovalMode;
          const nextMax: LocalApprovalMode =
            p.maxLocalApprovalMode !== undefined
              ? normalizeLocalApprovalMode(p.maxLocalApprovalMode)
              : current.maxLocalApprovalMode;
          const nextAuth =
            p.workspaceAuthorityOverride !== undefined
              ? p.workspaceAuthorityOverride
              : (current.workspaceAuthorityOverride ?? null);

          this.#db
            .prepare(
              `UPDATE workspace_environments
               SET name = ?,
                   description = ?,
                   runtime_kind = ?,
                   primary_repository_id = ?,
                   writable_repository_ids_json = ?,
                   reference_repository_ids_json = ?,
                   default_local_approval_mode = ?,
                   max_local_approval_mode = ?,
                   workspace_authority_json = ?,
                   updated_at = ?
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
            )
            .run(
              nextName,
              nextDesc,
              nextRuntime,
              nextPrimary,
              JSON.stringify(nextWritable),
              JSON.stringify(nextRefs),
              nextDefault,
              nextMax,
              nextAuth ? JSON.stringify(nextAuth) : null,
              ts,
              p.environmentId,
              p.workspaceConnectionId,
              p.memberId,
            );
          if (
            (p as { readonly invalidateProjectDefaults?: boolean })
              .invalidateProjectDefaults === true
          ) {
            this.#db
              .prepare(
                `DELETE FROM project_default_environments
                 WHERE workspace_connection_id = ? AND member_id = ? AND environment_id = ?`,
              )
              .run(p.workspaceConnectionId, p.memberId, p.environmentId);
          }
          const updated = this.#db
            .prepare("SELECT * FROM workspace_environments WHERE id = ?")
            .get(p.environmentId) as Record<string, unknown>;
          return mapWorkspaceEnvironment(updated);
        });
      }

      case "archive_workspace_environment": {
        const p = params as {
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly environmentId: string;
          readonly archived: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          const existing = this.#db
            .prepare(
              `SELECT * FROM workspace_environments
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
            )
            .get(p.environmentId, p.workspaceConnectionId, p.memberId) as
            | Record<string, unknown>
            | undefined;
          if (!existing) {
            return null;
          }
          this.#db
            .prepare(
              `UPDATE workspace_environments
               SET archived_at = ?, updated_at = ?
               WHERE id = ? AND workspace_connection_id = ? AND member_id = ?`,
            )
            .run(
              p.archived ? ts : null,
              ts,
              p.environmentId,
              p.workspaceConnectionId,
              p.memberId,
            );
          if (p.archived) {
            this.#db
              .prepare(
                `DELETE FROM project_default_environments
                 WHERE workspace_connection_id = ? AND member_id = ? AND environment_id = ?`,
              )
              .run(p.workspaceConnectionId, p.memberId, p.environmentId);
          }
          if (
            (p as { readonly invalidateProjectDefaults?: boolean })
              .invalidateProjectDefaults === true
          ) {
            this.#db
              .prepare(
                `DELETE FROM project_default_environments
                 WHERE workspace_connection_id = ? AND member_id = ? AND environment_id = ?`,
              )
              .run(p.workspaceConnectionId, p.memberId, p.environmentId);
          }
          const updated = this.#db
            .prepare("SELECT * FROM workspace_environments WHERE id = ?")
            .get(p.environmentId) as Record<string, unknown>;
          return mapWorkspaceEnvironment(updated);
        });
      }

      case "list_project_default_environments": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const rows = this.#db
          .prepare(
            `SELECT * FROM project_default_environments
             WHERE workspace_connection_id = ? AND member_id = ?
             ORDER BY project_record_id ASC`,
          )
          .all(workspaceConnectionId, memberId) as Array<
          Record<string, unknown>
        >;
        return rows.map(mapProjectDefaultEnvironment);
      }

      case "set_project_default_environment": {
        const p = params as {
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly projectRecordId: string;
          readonly environmentId: string | null;
          readonly consentedAuthorityFingerprint?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          if (p.environmentId === null) {
            this.#db
              .prepare(
                `DELETE FROM project_default_environments
                 WHERE workspace_connection_id = ? AND member_id = ? AND project_record_id = ?`,
              )
              .run(p.workspaceConnectionId, p.memberId, p.projectRecordId);
            return null;
          }
          const fingerprint =
            typeof p.consentedAuthorityFingerprint === "string" &&
            p.consentedAuthorityFingerprint.trim()
              ? p.consentedAuthorityFingerprint.trim()
              : null;
          this.#db
            .prepare(
              `INSERT INTO project_default_environments
               (workspace_connection_id, member_id, project_record_id, environment_id, consented_authority_fingerprint, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id, project_record_id)
               DO UPDATE SET environment_id = excluded.environment_id,
                             consented_authority_fingerprint = excluded.consented_authority_fingerprint,
                             updated_at = excluded.updated_at`,
            )
            .run(
              p.workspaceConnectionId,
              p.memberId,
              p.projectRecordId,
              p.environmentId,
              fingerprint,
              ts,
            );
          const row = this.#db
            .prepare(
              `SELECT * FROM project_default_environments
               WHERE workspace_connection_id = ? AND member_id = ? AND project_record_id = ?`,
            )
            .get(p.workspaceConnectionId, p.memberId, p.projectRecordId) as
            | Record<string, unknown>
            | undefined;
          return row ? mapProjectDefaultEnvironment(row) : null;
        });
      }

      case "list_project_default_dismissals": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const rows = this.#db
          .prepare(
            `SELECT * FROM project_default_dismissals
             WHERE workspace_connection_id = ? AND member_id = ?
             ORDER BY project_record_id ASC`,
          )
          .all(workspaceConnectionId, memberId) as Array<
          Record<string, unknown>
        >;
        return rows.map(mapProjectDefaultDismissal);
      }

      case "set_project_default_dismissal": {
        const p = params as {
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly projectRecordId: string;
          readonly dismissed: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          if (!p.dismissed) {
            this.#db
              .prepare(
                `DELETE FROM project_default_dismissals
                 WHERE workspace_connection_id = ? AND member_id = ? AND project_record_id = ?`,
              )
              .run(p.workspaceConnectionId, p.memberId, p.projectRecordId);
            return null;
          }
          this.#db
            .prepare(
              `INSERT INTO project_default_dismissals
               (workspace_connection_id, member_id, project_record_id, dismissed_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id, project_record_id)
               DO UPDATE SET dismissed_at = excluded.dismissed_at`,
            )
            .run(p.workspaceConnectionId, p.memberId, p.projectRecordId, ts);
          const row = this.#db
            .prepare(
              `SELECT * FROM project_default_dismissals
               WHERE workspace_connection_id = ? AND member_id = ? AND project_record_id = ?`,
            )
            .get(p.workspaceConnectionId, p.memberId, p.projectRecordId) as
            | Record<string, unknown>
            | undefined;
          return row ? mapProjectDefaultDismissal(row) : null;
        });
      }

      case "clear_workspace_environments_for_connection": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId =
          typeof params["memberId"] === "string"
            ? params["memberId"]
            : undefined;
        return this.#withTx(() => {
          if (memberId !== undefined) {
            this.#db
              .prepare(
                "DELETE FROM parent_folder_exclusions WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
            this.#db
              .prepare(
                "DELETE FROM project_default_dismissals WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
            this.#db
              .prepare(
                "DELETE FROM project_default_environments WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
            this.#db
              .prepare(
                "DELETE FROM workspace_environments WHERE workspace_connection_id = ? AND member_id = ?",
              )
              .run(workspaceConnectionId, memberId);
          } else {
            this.#db
              .prepare(
                "DELETE FROM parent_folder_exclusions WHERE workspace_connection_id = ?",
              )
              .run(workspaceConnectionId);
            this.#db
              .prepare(
                "DELETE FROM project_default_dismissals WHERE workspace_connection_id = ?",
              )
              .run(workspaceConnectionId);
            this.#db
              .prepare(
                "DELETE FROM project_default_environments WHERE workspace_connection_id = ?",
              )
              .run(workspaceConnectionId);
            this.#db
              .prepare(
                "DELETE FROM workspace_environments WHERE workspace_connection_id = ?",
              )
              .run(workspaceConnectionId);
          }
          return { ok: true };
        });
      }

      case "has_checkout_tombstone_or_archived_repo": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const canonicalPath = String(params["canonicalPath"]);
        const normalizedRemoteUrl =
          typeof params["normalizedRemoteUrl"] === "string" &&
          params["normalizedRemoteUrl"].trim()
            ? params["normalizedRemoteUrl"].trim()
            : null;
        const deletedCheckout = this.#db
          .prepare(
            `SELECT 1 FROM local_repository_checkouts
             WHERE workspace_connection_id = ? AND member_id = ? AND canonical_path = ? AND deleted_at IS NOT NULL
             LIMIT 1`,
          )
          .get(workspaceConnectionId, memberId, canonicalPath);
        const archivedForPath = this.#db
          .prepare(
            `SELECT 1 FROM local_repository_checkouts c
             JOIN workspace_repositories r ON r.id = c.repository_id
             WHERE c.workspace_connection_id = ? AND c.member_id = ? AND c.canonical_path = ? AND r.archived_at IS NOT NULL
             LIMIT 1`,
          )
          .get(workspaceConnectionId, memberId, canonicalPath);
        const activeForRemote =
          normalizedRemoteUrl !== null
            ? this.#db
                .prepare(
                  `SELECT 1 FROM workspace_repositories
                   WHERE workspace_connection_id = ? AND normalized_remote_url = ? AND archived_at IS NULL
                   LIMIT 1`,
                )
                .get(workspaceConnectionId, normalizedRemoteUrl)
            : undefined;
        const archivedForRemote =
          normalizedRemoteUrl !== null && !activeForRemote
            ? this.#db
                .prepare(
                  `SELECT 1 FROM workspace_repositories
                   WHERE workspace_connection_id = ? AND normalized_remote_url = ? AND archived_at IS NOT NULL
                   LIMIT 1`,
                )
                .get(workspaceConnectionId, normalizedRemoteUrl)
            : undefined;
        return {
          hasDeletedCheckout: Boolean(deletedCheckout),
          hasArchivedRepo: Boolean(archivedForPath || archivedForRemote),
        };
      }

      case "list_parent_folder_exclusions": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const parentCanonicalPath =
          typeof params["parentCanonicalPath"] === "string" &&
          params["parentCanonicalPath"].trim()
            ? params["parentCanonicalPath"].trim()
            : null;
        const rows = (
          parentCanonicalPath
            ? this.#db
                .prepare(
                  `SELECT * FROM parent_folder_exclusions
                   WHERE workspace_connection_id = ? AND member_id = ? AND parent_canonical_path = ?
                   ORDER BY child_canonical_path ASC`,
                )
                .all(workspaceConnectionId, memberId, parentCanonicalPath)
            : this.#db
                .prepare(
                  `SELECT * FROM parent_folder_exclusions
                   WHERE workspace_connection_id = ? AND member_id = ?
                   ORDER BY parent_canonical_path ASC, child_canonical_path ASC`,
                )
                .all(workspaceConnectionId, memberId)
        ) as Array<Record<string, unknown>>;
        return rows.map(mapParentFolderExclusion);
      }

      case "add_parent_folder_exclusion": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const parentCanonicalPath = String(params["parentCanonicalPath"]);
        const childCanonicalPath = String(params["childCanonicalPath"]);
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO parent_folder_exclusions
               (workspace_connection_id, member_id, parent_canonical_path, child_canonical_path, excluded_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(workspace_connection_id, member_id, parent_canonical_path, child_canonical_path)
               DO UPDATE SET excluded_at = excluded.excluded_at`,
            )
            .run(
              workspaceConnectionId,
              memberId,
              parentCanonicalPath,
              childCanonicalPath,
              ts,
            );
          const row = this.#db
            .prepare(
              `SELECT * FROM parent_folder_exclusions
               WHERE workspace_connection_id = ? AND member_id = ? AND parent_canonical_path = ? AND child_canonical_path = ?`,
            )
            .get(
              workspaceConnectionId,
              memberId,
              parentCanonicalPath,
              childCanonicalPath,
            ) as Record<string, unknown>;
          return mapParentFolderExclusion(row);
        });
      }

      case "remove_parent_folder_exclusion": {
        const workspaceConnectionId = String(params["workspaceConnectionId"]);
        const memberId = String(params["memberId"] ?? "");
        const parentCanonicalPath = String(params["parentCanonicalPath"]);
        const childCanonicalPath = String(params["childCanonicalPath"]);
        return this.#withTx(() => {
          const info = this.#db
            .prepare(
              `DELETE FROM parent_folder_exclusions
               WHERE workspace_connection_id = ? AND member_id = ? AND parent_canonical_path = ? AND child_canonical_path = ?`,
            )
            .run(
              workspaceConnectionId,
              memberId,
              parentCanonicalPath,
              childCanonicalPath,
            );
          return { ok: true as const, removed: Number(info.changes) > 0 };
        });
      }

      case "create_managed_worktree_bundle": {
        const p = params as {
          readonly id: string;
          readonly threadId: string;
          readonly workspaceConnectionId: string;
          readonly memberId: string;
          readonly bundleDir: string;
          readonly members: readonly {
            readonly id: string;
            readonly repositoryId?: string | null;
            readonly checkoutId?: string | null;
            readonly memberDirName: string;
            readonly repoRootPath: string;
            readonly worktreePath: string;
            readonly branchName?: string | null;
            readonly branchCreatedByBundle?: boolean;
            readonly baseCommitSha?: string | null;
            readonly baseRef?: string | null;
          }[];
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO managed_worktree_bundles
               (id, thread_id, workspace_connection_id, member_id, bundle_dir, status, created_at, removed_at, last_error)
               VALUES (?, ?, ?, ?, ?, 'provisioning', ?, NULL, NULL)`,
            )
            .run(
              p.id,
              p.threadId,
              p.workspaceConnectionId,
              p.memberId,
              p.bundleDir,
              ts,
            );
          const insertMember = this.#db.prepare(
            `INSERT INTO managed_worktree_members
             (id, bundle_id, repository_id, checkout_id, member_dir_name, repo_root_path, worktree_path, branch_name, branch_created_by_bundle, base_commit_sha, base_ref, status, created_at, removed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
          );
          for (const m of p.members) {
            insertMember.run(
              m.id,
              p.id,
              m.repositoryId ?? null,
              m.checkoutId ?? null,
              m.memberDirName,
              m.repoRootPath,
              m.worktreePath,
              m.branchName ?? null,
              m.branchCreatedByBundle ? 1 : 0,
              m.baseCommitSha ?? null,
              m.baseRef ?? null,
              ts,
            );
          }
          const bundleRow = this.#db
            .prepare("SELECT * FROM managed_worktree_bundles WHERE id = ?")
            .get(p.id) as Record<string, unknown>;
          const memberRows = this.#db
            .prepare(
              "SELECT * FROM managed_worktree_members WHERE bundle_id = ? ORDER BY member_dir_name ASC",
            )
            .all(p.id) as Array<Record<string, unknown>>;
          return mapManagedWorktreeBundle(bundleRow, memberRows);
        });
      }

      case "update_managed_worktree_bundle_status": {
        const p = params as {
          readonly bundleId: string;
          readonly status: ManagedWorktreeBundleStatus;
          readonly lastError?: string | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `UPDATE managed_worktree_bundles
               SET status = ?,
                   removed_at = CASE WHEN ? = 'removed' THEN COALESCE(removed_at, ?) ELSE removed_at END,
                   last_error = ?
               WHERE id = ?`,
            )
            .run(
              p.status,
              p.status,
              ts,
              p.lastError !== undefined ? p.lastError : null,
              p.bundleId,
            );
          const bundleRow = this.#db
            .prepare("SELECT * FROM managed_worktree_bundles WHERE id = ?")
            .get(p.bundleId) as Record<string, unknown> | undefined;
          if (!bundleRow) return null;
          const memberRows = this.#db
            .prepare(
              "SELECT * FROM managed_worktree_members WHERE bundle_id = ? ORDER BY member_dir_name ASC",
            )
            .all(p.bundleId) as Array<Record<string, unknown>>;
          return mapManagedWorktreeBundle(bundleRow, memberRows);
        });
      }

      case "update_managed_worktree_member_status": {
        const p = params as {
          readonly memberId: string;
          readonly status: ManagedWorktreeMemberStatus;
          readonly branchName?: string | null;
          readonly branchCreatedByBundle?: boolean;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `UPDATE managed_worktree_members
               SET status = ?,
                   branch_name = COALESCE(?, branch_name),
                   branch_created_by_bundle = CASE WHEN ? IS NULL THEN branch_created_by_bundle ELSE ? END,
                   removed_at = CASE WHEN ? = 'removed' THEN COALESCE(removed_at, ?) ELSE removed_at END
               WHERE id = ?`,
            )
            .run(
              p.status,
              p.branchName !== undefined ? p.branchName : null,
              p.branchCreatedByBundle !== undefined ? 1 : null,
              p.branchCreatedByBundle ? 1 : 0,
              p.status,
              ts,
              p.memberId,
            );
          const row = this.#db
            .prepare("SELECT * FROM managed_worktree_members WHERE id = ?")
            .get(p.memberId) as Record<string, unknown> | undefined;
          return row ? mapManagedWorktreeMember(row) : null;
        });
      }

      case "get_managed_worktree_bundle": {
        const bundleId = String(params["bundleId"]);
        const bundleRow = this.#db
          .prepare("SELECT * FROM managed_worktree_bundles WHERE id = ?")
          .get(bundleId) as Record<string, unknown> | undefined;
        if (!bundleRow) return null;
        const memberRows = this.#db
          .prepare(
            "SELECT * FROM managed_worktree_members WHERE bundle_id = ? ORDER BY member_dir_name ASC",
          )
          .all(bundleId) as Array<Record<string, unknown>>;
        return mapManagedWorktreeBundle(bundleRow, memberRows);
      }

      case "is_managed_worktree_bundle_referenced": {
        const bundleId = String(params["bundleId"]);
        const row = this.#db
          .prepare(
            "SELECT 1 FROM thread_environment_revisions WHERE worktree_bundle_id = ? LIMIT 1",
          )
          .get(bundleId);
        return Boolean(row);
      }

      case "list_managed_worktree_bundles": {
        const threadId =
          typeof params["threadId"] === "string" ? params["threadId"] : null;
        const status =
          typeof params["status"] === "string" ? params["status"] : null;
        const bundleRows = (
          threadId && status
            ? this.#db
                .prepare(
                  "SELECT * FROM managed_worktree_bundles WHERE thread_id = ? AND status = ? ORDER BY created_at ASC",
                )
                .all(threadId, status)
            : threadId
              ? this.#db
                  .prepare(
                    "SELECT * FROM managed_worktree_bundles WHERE thread_id = ? ORDER BY created_at ASC",
                  )
                  .all(threadId)
              : status
                ? this.#db
                    .prepare(
                      "SELECT * FROM managed_worktree_bundles WHERE status = ? ORDER BY created_at ASC",
                    )
                    .all(status)
                : this.#db
                    .prepare(
                      "SELECT * FROM managed_worktree_bundles ORDER BY created_at ASC",
                    )
                    .all()
        ) as Array<Record<string, unknown>>;
        return bundleRows.map((bundleRow) => {
          const memberRows = this.#db
            .prepare(
              "SELECT * FROM managed_worktree_members WHERE bundle_id = ? ORDER BY member_dir_name ASC",
            )
            .all(String(bundleRow["id"])) as Array<Record<string, unknown>>;
          return mapManagedWorktreeBundle(bundleRow, memberRows);
        });
      }

      case "close": {
        this.#db.close();
        enforceDbFilePermissions(this.#dbPath);
        return { ok: true };
      }

      default:
        throw new Error(`Unknown sqlite-worker method: ${method}`);
    }
  }
}

if (parentPort) {
  const data = workerData as WorkerInitData;
  const engine = new SqliteWorkerEngine(data.dbPath, data.blobsDir);
  parentPort.on("message", (req: WorkerRequest) => {
    try {
      const result = engine.handle(req.method, req.params ?? {});
      parentPort!.postMessage({ id: req.id, ok: true, result });
      if (req.method === "close") {
        parentPort!.close();
      }
    } catch (err) {
      parentPort!.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
