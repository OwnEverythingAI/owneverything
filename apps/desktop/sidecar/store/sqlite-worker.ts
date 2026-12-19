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
  type ChildProcessRecord,
  type ComposeDraftState,
  type DeviceExecutionGrant,
  type InteractionKind,
  type InteractionStatus,
  type LocalApprovalMode,
  type MessageContentBlock,
  type MessageRole,
  type PausedCheckpointEntry,
  type ProviderSession,
  type ProviderSessionStatus,
  type QueuedInput,
  type QueuedInputStatus,
  type RememberedComposerDefaults,
  type ThreadEvent,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadMessageContent,
  type ThreadRecord,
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
  type WorkspaceConnection,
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
    capabilityProfile:
      row["capability_profile"] != null
        ? (String(row["capability_profile"]) as CapabilityProfile)
        : null,
    environmentKind: String(row["environment_kind"]) as ProviderSession["environmentKind"],
    cwd: String(row["cwd"]),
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

function mapThreadRecord(row: Record<string, unknown>): ThreadRecord {
  return {
    threadId: String(row["thread_id"]),
    workspaceId: String(row["workspace_id"]),
    module: String(row["module"]),
    entity: String(row["entity"]),
    recordId: String(row["record_id"]),
    label: String(row["label"]),
    createdAt: String(row["created_at"]),
  };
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

function mapComposeDraft(row: Record<string, unknown>): ComposeDraftState {
  const envKind = normalizeEnvironmentKind(row["environment_kind"]);
  const rawMode = normalizeLocalApprovalMode(row["local_approval_mode"]);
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
          connection?: WorkspaceConnection | null;
        };
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO threads
               (id, title, workspace_connection_id, archived_at, pinned, section, execution_policy_json, environment_kind, environment_config_json, origin_kind, origin_ref, schedule_id, schedule_run_id, agent_run_id, thread_key, created_at, updated_at)
               VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.id,
              p.title,
              p.workspaceConnectionId,
              p.pinned ? 1 : 0,
              p.section ?? "default",
              JSON.stringify(p.executionPolicy),
              p.environmentKind,
              JSON.stringify(p.environmentConfig ?? {}),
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
              p.environmentKind,
              JSON.stringify(p.environmentConfig ?? {}),
              ts,
              p.threadId,
            );
          const envCfg = p.environmentConfig ?? {};
          const updatedRow = this.#db
            .prepare("SELECT * FROM threads WHERE id = ?")
            .get(p.threadId) as Record<string, unknown>;
          const updatedSummary = this.#buildThreadSummary(updatedRow);
          const event = this.#appendEventInTx({
            threadId: p.threadId,
            kind: "environment_updated",
            payload: {
              capabilityProfile: storedPolicy.capabilityProfile,
              environmentKind: p.environmentKind,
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

      case "upsert_provider_session": {
        const s = params["session"] as ProviderSession;
        this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO provider_sessions
               (id, thread_id, provider_id, provider_version, remote_session_id, model, effort, config_generation, capability_profile, environment_kind, cwd, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 provider_version = excluded.provider_version,
                 remote_session_id = excluded.remote_session_id,
                 model = excluded.model,
                 effort = excluded.effort,
                 config_generation = excluded.config_generation,
                 capability_profile = excluded.capability_profile,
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
              s.capabilityProfile ?? null,
              s.environmentKind,
              s.cwd,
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
            this.#db
              .prepare(
                `INSERT INTO queued_inputs
                 (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, provider_specified, model_specified, effort_specified, execution_policy_json, status, client_request_id, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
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
          this.#db
            .prepare(
              `INSERT INTO queued_inputs
               (id, thread_id, position, text, attachments_json, model_override, provider_id, effort, provider_specified, model_specified, effort_specified, execution_policy_json, status, client_request_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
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
        return this.#withTx(() => {
          this.#db
            .prepare(
              `INSERT INTO thread_records
               (thread_id, workspace_id, module, entity, record_id, label, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(thread_id, workspace_id, module, entity, record_id)
               DO UPDATE SET label = excluded.label`,
            )
            .run(
              r.threadId,
              r.workspaceId,
              r.module,
              r.entity,
              r.recordId,
              r.label,
              ts,
            );
          const record: ThreadRecord = {
            threadId: r.threadId,
            workspaceId: r.workspaceId,
            module: r.module,
            entity: r.entity,
            recordId: r.recordId,
            label: r.label,
            createdAt: ts,
          };
          const event = this.#appendEventInTx({
            threadId: r.threadId,
            kind: "record_attached",
            payload: {
              workspaceId: r.workspaceId,
              module: r.module,
              entity: r.entity,
              recordId: r.recordId,
              label: r.label,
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
               (id, workspace_id, member_id, schedule_id, command_identity, working_dir, config_version, status, granted_at, invalidated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 command_identity = excluded.command_identity,
                 working_dir = excluded.working_dir,
                 config_version = excluded.config_version,
                 status = excluded.status,
                 invalidated_at = excluded.invalidated_at`,
            )
            .run(
              g.id,
              g.workspaceId,
              g.memberId,
              g.scheduleId,
              g.commandIdentity,
              g.workingDir,
              g.configVersion,
              g.status,
              g.grantedAt,
              g.invalidatedAt,
            );
          return g;
        });
      }

      case "invalidate_device_execution_grants": {
        const p = params as { workspaceId: string; scheduleId: string };
        const ts = nowIso();
        return this.#withTx(() => {
          const res = this.#db
            .prepare(
              "UPDATE device_execution_grants SET status = 'invalidated', invalidated_at = ? WHERE workspace_id = ? AND schedule_id = ? AND status = 'active'",
            )
            .run(ts, p.workspaceId, p.scheduleId);
          return { invalidated: res.changes };
        });
      }

      case "get_active_device_execution_grant": {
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
               AND command_identity = ? AND working_dir = ? AND config_version = ?
               AND status = 'active'
             LIMIT 1`,
          )
          .get(
            p.workspaceId,
            p.memberId,
            p.scheduleId,
            p.commandIdentity,
            p.workingDir,
            p.configVersion,
          ) as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        };
      }

      case "list_device_execution_grants": {
        const workspaceId = params["workspaceId"] as string | undefined;
        const rows = (
          workspaceId
            ? this.#db
                .prepare(
                  "SELECT * FROM device_execution_grants WHERE workspace_id = ? ORDER BY granted_at DESC",
                )
                .all(workspaceId)
            : this.#db
                .prepare(
                  "SELECT * FROM device_execution_grants ORDER BY granted_at DESC",
                )
                .all()
        ) as Array<Record<string, unknown>>;
        return rows.map((row) => ({
          id: String(row["id"]),
          workspaceId: String(row["workspace_id"]),
          memberId: String(row["member_id"]),
          scheduleId: String(row["schedule_id"]),
          commandIdentity: String(row["command_identity"]),
          workingDir: String(row["working_dir"]),
          configVersion: String(row["config_version"]),
          status: String(row["status"]) as DeviceExecutionGrant["status"],
          grantedAt: String(row["granted_at"]),
          invalidatedAt:
            row["invalidated_at"] != null ? String(row["invalidated_at"]) : null,
        }));
      }

      case "revoke_device_execution_grant": {
        const grantId = String(params["grantId"]);
        const ts = nowIso();
        return this.#withTx(() => {
          this.#db
            .prepare(
              "UPDATE device_execution_grants SET status = 'revoked', invalidated_at = ? WHERE id = ?",
            )
            .run(ts, grantId);
          return { ok: true };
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
          connection?: WorkspaceConnection | null;
          memberId?: string;
          draftId?: string;
          clearComposeDraft?: boolean;
          text: string;
          attachments: ThreadAttachment[];
          providerSessionId: string | null;
          principalKind: string;
          triggerKind: string;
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

          this.#db
            .prepare(
              `INSERT INTO threads
               (id, title, workspace_connection_id, member_id, archived_at, pinned, section, execution_policy_json, environment_kind, environment_config_json, origin_kind, origin_ref, schedule_id, schedule_run_id, agent_run_id, thread_key, client_request_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              p.id,
              finalTitle,
              p.workspaceConnectionId,
              principalMemberId,
              p.pinned ? 1 : 0,
              p.section ?? "default",
              JSON.stringify(p.executionPolicy),
              p.environmentKind,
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
            updatedThreadEvents: [] as ThreadEvent[],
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

          this.#db
            .prepare(
              `INSERT INTO compose_drafts
               (workspace_connection_id, member_id, connection_generation, draft_id, text, attachments_json, provider_id, model, effort, environment_kind, folder_path, use_worktree, local_approval_mode, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                 (workspace_connection_id, member_id, connection_generation, draft_id, text, attachments_json, provider_id, model, effort, environment_kind, folder_path, use_worktree, local_approval_mode, updated_at)
                 VALUES (?, ?, ?, ?, '', ?, NULL, NULL, NULL, 'workspace-only', NULL, 0, 'standard', ?)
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

          this.#db
            .prepare(
              `INSERT INTO workspace_composer_defaults
               (workspace_connection_id, member_id, connection_generation, provider_id, model, effort, environment_kind, folder_path, prefer_worktree, local_approval_mode, auto_accept_edits_opt_in, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                   WHERE t.environment_kind = 'workspace-only'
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
