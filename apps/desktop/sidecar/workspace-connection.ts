import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ThreadStore } from "./store/thread-store.ts";
import {
  computeAgentReceiptLookupHashes,
  computeReceiptLookupHashes,
} from "./thread-host.ts";
import type {
  WorkspaceConnection,
  WorkspaceConnectionStatus,
  WorkspaceMemberRole,
} from "./types.ts";
import {
  WorkspaceActionError,
  WorkspaceClient,
  bootstrapLocalOwnerAccount,
  checkLocalSetupAvailable,
  normalizeWorkspaceOrigin,
} from "./workspace-client.ts";

export interface WorkspaceConnectionRecord extends WorkspaceConnection {
  readonly tokenId: string | null;
}

export interface WorkspaceRevocationEvent {
  readonly workspaceConnectionId: string;
  readonly previousMemberId: string;
  readonly previousGeneration: number;
  readonly newMemberId: string | null;
  readonly newGeneration: number | null;
  readonly reason:
    | "unpaired"
    | "token_changed"
    | "principal_swap"
    | "token_revoked";
}

export interface LocalBootstrapInput {
  readonly baseUrl: string;
  readonly name?: string | undefined;
  readonly installationId?: string | null | undefined;
  readonly personalToken?: string | null | undefined;
  readonly authSecret?: string | null | undefined;
  readonly ownerEmail?: string | null | undefined;
  readonly ownerPassword?: string | null | undefined;
  readonly tokenId?: string | null | undefined;
  readonly memberId?: string | null | undefined;
  readonly onPersistCredentials?: (creds: {
    readonly installationId: string;
    readonly personalToken: string;
    readonly ownerEmail: string;
    readonly ownerPassword: string;
  }) => Promise<void> | void;
}

export interface PairedConnectionInput {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly installationId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly memberRole?: WorkspaceMemberRole | undefined;
  readonly tokenId?: string | null | undefined;
}

export interface ReceiptReconciliationResult {
  readonly status: "succeeded" | "failed" | "unknown_outcome";
  readonly receipt?: Record<string, unknown> | null;
  readonly errorMessage?: string | null;
}

export interface WorkspaceConnectionRegistryOptions {
  readonly store?: ThreadStore | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly onRevoked?: ((event: WorkspaceRevocationEvent) => void) | undefined;
  readonly onConnectionChanged?:
    | ((connection: WorkspaceConnectionRecord) => void)
    | undefined;
}

interface InternalConnectionEntry {
  record: WorkspaceConnectionRecord;
  token: string | null;
  tokenHash: string | null;
  client: WorkspaceClient | null;
}

interface VerifiedIdentity {
  readonly memberId: string;
  readonly memberRole: WorkspaceMemberRole;
  readonly tokenId: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function toStoredConnection(
  record: WorkspaceConnectionRecord,
): WorkspaceConnection {
  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    baseUrl: record.baseUrl,
    installationId: record.installationId,
    memberId: record.memberId,
    memberRole: record.memberRole,
    generation: record.generation,
    status: record.status,
    updatedAt: record.updatedAt,
  };
}

function parseRole(raw: unknown): WorkspaceMemberRole | null {
  if (raw === "owner" || raw === "editor" || raw === "viewer") {
    return raw;
  }
  return null;
}

function extractIdentityFields(raw: unknown): {
  memberId?: string;
  memberRole?: WorkspaceMemberRole;
  tokenId?: string | null;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const nested =
    obj["me"] && typeof obj["me"] === "object"
      ? (obj["me"] as Record<string, unknown>)
      : obj["member"] && typeof obj["member"] === "object"
        ? (obj["member"] as Record<string, unknown>)
        : obj;
  const idCandidate =
    nested["memberId"] ?? nested["userId"] ?? nested["id"];
  const roleCandidate =
    nested["memberRole"] ?? nested["role"];
  const tokenCandidate =
    nested["tokenId"] ?? obj["tokenId"];
  return {
    ...(typeof idCandidate === "string" && idCandidate.trim()
      ? { memberId: idCandidate.trim() }
      : {}),
    ...(parseRole(roleCandidate) ? { memberRole: parseRole(roleCandidate)! } : {}),
    ...(typeof tokenCandidate === "string" && tokenCandidate.trim()
      ? { tokenId: tokenCandidate.trim() }
      : {}),
  };
}

function extractMemberArray(raw: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(raw)) {
    return raw.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj["members"])) {
      return obj["members"].filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      );
    }
  }
  return null;
}

function isAuthRejectionStatus(status: number): boolean {
  return status === 401 || status === 403;
}

export class WorkspaceConnectionRegistry {
  readonly #store?: ThreadStore | undefined;
  readonly #fetchFn?: typeof fetch | undefined;
  readonly #entries = new Map<string, InternalConnectionEntry>();
  readonly #mutationSeq = new Map<string, number>();
  readonly #revocationListeners = new Set<
    (event: WorkspaceRevocationEvent) => void
  >();
  readonly #changeListeners = new Set<
    (connection: WorkspaceConnectionRecord) => void
  >();

  constructor(options: WorkspaceConnectionRegistryOptions = {}) {
    this.#store = options.store;
    this.#fetchFn = options.fetchFn;
    if (options.onRevoked) {
      this.#revocationListeners.add(options.onRevoked);
    }
    if (options.onConnectionChanged) {
      this.#changeListeners.add(options.onConnectionChanged);
    }
  }

  onRevocation(
    listener: (event: WorkspaceRevocationEvent) => void,
  ): () => void {
    this.#revocationListeners.add(listener);
    return () => {
      this.#revocationListeners.delete(listener);
    };
  }

  onChange(
    listener: (connection: WorkspaceConnectionRecord) => void,
  ): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  #currentSeq(connectionId: string): number {
    return this.#mutationSeq.get(connectionId) ?? 0;
  }

  #bumpSeq(connectionId: string): number {
    const next = this.#currentSeq(connectionId) + 1;
    this.#mutationSeq.set(connectionId, next);
    return next;
  }

  #isStaleOp(
    connectionId: string,
    expectedSeq: number,
    expectedEntry?: InternalConnectionEntry,
  ): boolean {
    if (this.#currentSeq(connectionId) !== expectedSeq) return true;
    if (
      expectedEntry !== undefined &&
      this.#entries.get(connectionId) !== expectedEntry
    ) {
      return true;
    }
    return false;
  }

  #staleReturnRecord(
    connectionId: string,
    existing: InternalConnectionEntry | undefined,
    persisted: WorkspaceConnection | WorkspaceConnectionRecord | null,
    fallback: WorkspaceConnectionRecord,
  ): WorkspaceConnectionRecord {
    const live = this.#entries.get(connectionId)?.record;
    if (live) return live;
    if (existing?.record) return existing.record;
    if (persisted) {
      return {
        ...persisted,
        tokenId: "tokenId" in persisted ? persisted.tokenId : null,
      };
    }
    return fallback;
  }

  #emitRevocation(event: WorkspaceRevocationEvent): void {
    for (const listener of this.#revocationListeners) {
      try {
        listener(event);
      } catch {
        // Listener isolation
      }
    }
  }

  #emitChange(connection: WorkspaceConnectionRecord): void {
    for (const listener of this.#changeListeners) {
      try {
        listener(connection);
      } catch {
        // Listener isolation
      }
    }
  }

  async #persistRecord(record: WorkspaceConnectionRecord): Promise<void> {
    if (this.#store) {
      await this.#store.upsertConnection(toStoredConnection(record));
    }
    this.#emitChange(record);
  }

  async hydrateFromStore(): Promise<WorkspaceConnectionRecord[]> {
    if (!this.#store) return this.listConnections();
    const stored = await this.#store.listConnections();
    for (const conn of stored) {
      if (!this.#entries.has(conn.id)) {
        const record: WorkspaceConnectionRecord = {
          ...conn,
          status: conn.status === "revoked" ? "revoked" : "offline",
          tokenId: null,
        };
        this.#entries.set(conn.id, {
          record,
          token: null,
          tokenHash: null,
          client: null,
        });
      }
    }
    return this.listConnections();
  }

  getConnection(connectionId: string): WorkspaceConnectionRecord | null {
    return this.#entries.get(connectionId)?.record ?? null;
  }

  listConnections(): WorkspaceConnectionRecord[] {
    return Array.from(this.#entries.values()).map((e) => e.record);
  }

  getClient(
    connectionId: string,
    expected?: {
      readonly memberId?: string | undefined;
      readonly generation?: number | undefined;
    },
  ): WorkspaceClient | null {
    const entry = this.#entries.get(connectionId);
    if (!entry || entry.record.status !== "connected") {
      return null;
    }
    if (
      expected?.memberId !== undefined &&
      entry.record.memberId !== expected.memberId
    ) {
      return null;
    }
    if (
      expected?.generation !== undefined &&
      entry.record.generation !== expected.generation
    ) {
      return null;
    }
    return entry.client;
  }

  getToken(connectionId: string): string | null {
    const entry = this.#entries.get(connectionId);
    if (!entry || entry.record.status !== "connected") {
      return null;
    }
    return entry.token;
  }

  isPrincipalActive(params: {
    readonly workspaceConnectionId: string;
    readonly installationId: string;
    readonly memberId: string;
    readonly connectionGeneration: number;
  }): boolean {
    const entry = this.#entries.get(params.workspaceConnectionId);
    if (!entry) return false;
    const r = entry.record;
    return (
      r.status === "connected" &&
      r.installationId === params.installationId &&
      r.memberId === params.memberId &&
      r.generation === params.connectionGeneration
    );
  }

  async #verifyTokenIdentity(
    client: WorkspaceClient,
    tokenHash: string,
    hints: {
      readonly defaultMemberId: string;
      readonly defaultRole: WorkspaceMemberRole;
      readonly explicitRole?: WorkspaceMemberRole | undefined;
      readonly defaultTokenId: string | null;
      readonly previousSameToken?: WorkspaceConnectionRecord | undefined;
    },
  ): Promise<VerifiedIdentity> {
    try {
      const whoami = await client.callAction<unknown>(
        "workspace.member.whoami",
        {},
      );
      const whoamiFields = extractIdentityFields(whoami);
      const memberId =
        whoamiFields.memberId ||
        hints.previousSameToken?.memberId ||
        hints.defaultMemberId ||
        `member-${tokenHash.slice(0, 12)}`;
      return {
        memberId,
        memberRole:
          whoamiFields.memberRole ??
          hints.explicitRole ??
          hints.previousSameToken?.memberRole ??
          hints.defaultRole,
        tokenId:
          whoamiFields.tokenId ??
          hints.defaultTokenId ??
          hints.previousSameToken?.tokenId ??
          null,
      };
    } catch (err) {
      const isUnknownAction =
        err instanceof WorkspaceActionError &&
        (err.status === 404 ||
          err.code === "UNKNOWN_ACTION" ||
          /unknown action/i.test(err.message));
      if (!isUnknownAction) {
        throw err;
      }
    }

    const res = await client.callAction<unknown>("workspace.member.list", {
      limit: 50,
    });
    const direct = extractIdentityFields(res);
    const members = extractMemberArray(res);
    const isMultiMember = Boolean(members && members.length > 1 && !direct.memberId);

    const matchedMember =
      isMultiMember && hints.defaultMemberId && members
        ? members.find((m) => m["id"] === hints.defaultMemberId)
        : undefined;

    let memberId =
      direct.memberId ??
      (members && members.length === 1 && typeof members[0]?.["id"] === "string"
        ? String(members[0]["id"])
        : typeof matchedMember?.["id"] === "string"
          ? String(matchedMember["id"])
          : undefined);
    const memberRole =
      direct.memberRole ??
      (members && members.length === 1
        ? (parseRole(members[0]?.["role"]) ?? undefined)
        : matchedMember
          ? (parseRole(matchedMember["role"]) ?? undefined)
          : undefined);

    if (!memberId) {
      if (hints.previousSameToken?.memberId) {
        memberId = hints.previousSameToken.memberId;
      } else if (hints.defaultMemberId) {
        memberId = hints.defaultMemberId;
      } else {
        memberId = `member-${tokenHash.slice(0, 12)}`;
      }
    }

    if (isMultiMember) {
      return {
        memberId,
        memberRole:
          memberRole ??
          hints.explicitRole ??
          hints.previousSameToken?.memberRole ??
          "viewer",
        tokenId: null,
      };
    }

    const tokenId = direct.tokenId ?? hints.defaultTokenId;
    return {
      memberId,
      memberRole:
        memberRole ??
        hints.explicitRole ??
        hints.previousSameToken?.memberRole ??
        hints.defaultRole,
      tokenId: tokenId ?? hints.previousSameToken?.tokenId ?? null,
    };
  }

  async connectLocal(
    input: LocalBootstrapInput,
    options?: {
      readonly expectedSeq?: number | undefined;
      readonly expectedEntry?: InternalConnectionEntry | undefined;
    },
  ): Promise<WorkspaceConnectionRecord> {
    const mySeq = options?.expectedSeq ?? this.#bumpSeq("local");
    const expectedEntry = options?.expectedEntry;
    const origin = normalizeWorkspaceOrigin(input.baseUrl);
    const name = input.name?.trim() || "Local Mode";
    const existing = this.#entries.get("local");
    const persisted = existing?.record ?? (await this.#store?.getConnection("local")) ?? null;
    const localFallback = (): WorkspaceConnectionRecord => ({
      id: "local",
      kind: "local",
      name,
      baseUrl: origin,
      installationId: input.installationId?.trim() || "local",
      memberId: "",
      memberRole: "owner",
      tokenId: null,
      generation: 1,
      status: "offline",
      updatedAt: new Date().toISOString(),
    });
    if (this.#isStaleOp("local", mySeq, expectedEntry)) {
      return this.#staleReturnRecord(
        "local",
        existing,
        persisted,
        localFallback(),
      );
    }
    const installationId =
      input.installationId?.trim() ||
      persisted?.installationId ||
      randomUUID();

    let token = input.personalToken?.trim() || null;
    let resolvedMemberId = input.memberId?.trim() || persisted?.memberId || "";
    let resolvedTokenId = input.tokenId?.trim() || existing?.record.tokenId || null;
    let verified: VerifiedIdentity | null = null;
    let lastErrorStatus: number | null = null;

    if (token) {
      const candidateClient = new WorkspaceClient({
        workspaceId: "local",
        baseUrl: origin,
        token,
        fetchFn: this.#fetchFn,
      });
      try {
        verified = await this.#verifyTokenIdentity(
          candidateClient,
          sha256Hex(token),
          {
            defaultMemberId: resolvedMemberId || "local-owner",
            defaultRole: "owner",
            defaultTokenId: resolvedTokenId,
            previousSameToken:
              existing && existing.tokenHash === sha256Hex(token)
                ? existing.record
                : undefined,
          },
        );
      } catch (err) {
        if (
          err instanceof WorkspaceActionError &&
          isAuthRejectionStatus(err.status)
        ) {
          lastErrorStatus = err.status;
          token = null;
        } else {
          if (this.#isStaleOp("local", mySeq, expectedEntry)) {
            return this.#staleReturnRecord(
              "local",
              existing,
              persisted,
              localFallback(),
            );
          }
          const tokenHash = sha256Hex(token);
          const nextGen =
            existing &&
            existing.tokenHash &&
            existing.tokenHash !== tokenHash
              ? existing.record.generation + 1
              : (existing?.record.generation ?? persisted?.generation ?? 1);
          if (
            existing &&
            existing.tokenHash &&
            existing.tokenHash !== tokenHash
          ) {
            this.#emitRevocation({
              workspaceConnectionId: "local",
              previousMemberId: existing.record.memberId,
              previousGeneration: existing.record.generation,
              newMemberId: resolvedMemberId || existing.record.memberId,
              newGeneration: nextGen,
              reason: "token_changed",
            });
          }
          const offlineRecord: WorkspaceConnectionRecord = {
            id: "local",
            kind: "local",
            name,
            baseUrl: origin,
            installationId,
            memberId: resolvedMemberId || existing?.record.memberId || "local-owner",
            memberRole: "owner",
            tokenId: resolvedTokenId,
            generation: nextGen,
            status: "offline",
            updatedAt: new Date().toISOString(),
          };
          this.#entries.set("local", {
            record: offlineRecord,
            token,
            tokenHash,
            client: candidateClient,
          });
          await this.#persistRecord(offlineRecord);
          return offlineRecord;
        }
      }
    }

    if (!token) {
      if (this.#isStaleOp("local", mySeq, expectedEntry)) {
        return this.#staleReturnRecord(
          "local",
          existing,
          persisted,
          localFallback(),
        );
      }
      let setupAvailable = false;
      try {
        setupAvailable = await checkLocalSetupAvailable(origin, {
          fetchFn: this.#fetchFn,
        });
      } catch (err) {
        if (this.#isStaleOp("local", mySeq, expectedEntry)) {
          return this.#staleReturnRecord(
            "local",
            existing,
            persisted,
            localFallback(),
          );
        }
        const offlineRecord: WorkspaceConnectionRecord = {
          id: "local",
          kind: "local",
          name,
          baseUrl: origin,
          installationId,
          memberId: resolvedMemberId || existing?.record.memberId || "local-owner",
          memberRole: "owner",
          tokenId: resolvedTokenId,
          generation: existing?.record.generation ?? persisted?.generation ?? 1,
          status:
            err instanceof WorkspaceActionError &&
            isAuthRejectionStatus(err.status)
              ? "auth_required"
              : "offline",
          updatedAt: new Date().toISOString(),
        };
        this.#entries.set("local", {
          record: offlineRecord,
          token: null,
          tokenHash: null,
          client: null,
        });
        await this.#persistRecord(offlineRecord);
        return offlineRecord;
      }

      if (this.#isStaleOp("local", mySeq, expectedEntry)) {
        return this.#staleReturnRecord(
          "local",
          existing,
          persisted,
          localFallback(),
        );
      }

      if (setupAvailable && input.authSecret && input.authSecret.length >= 32) {
        const ownerEmail =
          input.ownerEmail?.trim().toLowerCase() || "local@owneverything.local";
        const ownerPassword =
          input.ownerPassword && input.ownerPassword.length >= 24
            ? input.ownerPassword
            : randomBytes(24).toString("base64url");

        try {
          const bootstrapped = await bootstrapLocalOwnerAccount({
            baseUrl: origin,
            authSecret: input.authSecret,
            organizationId: "local",
            name: "Local Owner",
            email: ownerEmail,
            password: ownerPassword,
            tokenName: "OwnEverything Desktop",
            fetchFn: this.#fetchFn,
          });
          if (this.#isStaleOp("local", mySeq, expectedEntry)) {
            return this.#staleReturnRecord(
              "local",
              existing,
              persisted,
              localFallback(),
            );
          }
          token = bootstrapped.personalToken;
          resolvedMemberId =
            bootstrapped.userId || resolvedMemberId || "local-owner";
          resolvedTokenId = bootstrapped.tokenId ?? resolvedTokenId;

          await input.onPersistCredentials?.({
            installationId,
            personalToken: token,
            ownerEmail,
            ownerPassword,
          });
          if (this.#isStaleOp("local", mySeq, expectedEntry)) {
            return this.#staleReturnRecord(
              "local",
              existing,
              persisted,
              localFallback(),
            );
          }

          const client = new WorkspaceClient({
            workspaceId: "local",
            baseUrl: origin,
            token,
            fetchFn: this.#fetchFn,
          });
          verified = await this.#verifyTokenIdentity(client, sha256Hex(token), {
            defaultMemberId: resolvedMemberId,
            defaultRole: "owner",
            defaultTokenId: resolvedTokenId,
          }).catch(() => ({
            memberId: resolvedMemberId || "local-owner",
            memberRole: "owner" as const,
            tokenId: resolvedTokenId,
          }));
        } catch (err) {
          if (
            err instanceof WorkspaceActionError &&
            (err.status === 409 || isAuthRejectionStatus(err.status))
          ) {
            setupAvailable = false;
          } else {
            throw err;
          }
        }
      }

      if (!token) {
        if (this.#isStaleOp("local", mySeq, expectedEntry)) {
          return this.#staleReturnRecord(
            "local",
            existing,
            persisted,
            localFallback(),
          );
        }
        const nextGen = existing
          ? existing.record.generation + (existing.tokenHash ? 1 : 0)
          : (persisted?.generation ?? 1);
        if (existing && existing.tokenHash) {
          this.#emitRevocation({
            workspaceConnectionId: "local",
            previousMemberId: existing.record.memberId,
            previousGeneration: existing.record.generation,
            newMemberId: null,
            newGeneration: nextGen,
            reason:
              lastErrorStatus !== null ? "token_revoked" : "token_changed",
          });
        }
        const authRequiredRecord: WorkspaceConnectionRecord = {
          id: "local",
          kind: "local",
          name,
          baseUrl: origin,
          installationId,
          memberId: resolvedMemberId || existing?.record.memberId || "",
          memberRole: "owner",
          tokenId: null,
          generation: nextGen,
          status: "auth_required",
          updatedAt: new Date().toISOString(),
        };
        this.#entries.set("local", {
          record: authRequiredRecord,
          token: null,
          tokenHash: null,
          client: null,
        });
        await this.#persistRecord(authRequiredRecord);
        return authRequiredRecord;
      }
    }

    if (this.#isStaleOp("local", mySeq, expectedEntry)) {
      return this.#staleReturnRecord(
        "local",
        existing,
        persisted,
        localFallback(),
      );
    }

    const tokenHash = sha256Hex(token);
    const finalIdentity = verified ?? {
      memberId: resolvedMemberId || "local-owner",
      memberRole: "owner" as const,
      tokenId: resolvedTokenId,
    };

    const prevRecord = existing?.record ?? persisted;
    const prevTokenHash = existing?.tokenHash ?? null;
    const tokenChanged =
      prevTokenHash !== null && prevTokenHash !== tokenHash;
    const memberSwapped =
      prevRecord !== null &&
      prevRecord.memberId !== "" &&
      finalIdentity.memberId !== "" &&
      prevRecord.memberId !== finalIdentity.memberId;

    const generation =
      prevRecord && (tokenChanged || memberSwapped)
        ? prevRecord.generation + 1
        : (prevRecord?.generation ?? 1);

    if (prevRecord && (tokenChanged || memberSwapped)) {
      this.#emitRevocation({
        workspaceConnectionId: "local",
        previousMemberId: prevRecord.memberId,
        previousGeneration: prevRecord.generation,
        newMemberId: finalIdentity.memberId,
        newGeneration: generation,
        reason: memberSwapped ? "principal_swap" : "token_changed",
      });
    }

    const client = new WorkspaceClient({
      workspaceId: "local",
      baseUrl: origin,
      token,
      fetchFn: this.#fetchFn,
    });
    const record: WorkspaceConnectionRecord = {
      id: "local",
      kind: "local",
      name,
      baseUrl: origin,
      installationId,
      memberId: finalIdentity.memberId,
      memberRole: finalIdentity.memberRole,
      tokenId: finalIdentity.tokenId,
      generation,
      status: "connected",
      updatedAt: new Date().toISOString(),
    };
    this.#entries.set("local", {
      record,
      token,
      tokenHash,
      client,
    });
    await this.#persistRecord(record);
    return record;
  }

  async connectPaired(
    input: PairedConnectionInput,
    options?: {
      readonly expectedSeq?: number | undefined;
      readonly expectedEntry?: InternalConnectionEntry | undefined;
    },
  ): Promise<WorkspaceConnectionRecord> {
    const id = input.id.trim();
    if (!id || id === "local") {
      throw new Error(`Invalid paired workspace connection id: "${input.id}"`);
    }
    const origin = normalizeWorkspaceOrigin(input.baseUrl);
    const token = input.token.trim();
    if (!token) {
      throw new Error(`Paired workspace "${id}" requires a bearer token`);
    }

    const mySeq = options?.expectedSeq ?? this.#bumpSeq(id);
    const expectedEntry = options?.expectedEntry;
    const tokenHash = sha256Hex(token);
    const existing = this.#entries.get(id);
    const persisted = existing?.record ?? (await this.#store?.getConnection(id)) ?? null;
    const pairedFallback = (): WorkspaceConnectionRecord => ({
      id,
      kind: "paired",
      name: input.name.trim() || id,
      baseUrl: origin,
      installationId: input.installationId?.trim() || id,
      memberId: "",
      memberRole: input.memberRole ?? "viewer",
      tokenId: null,
      generation: 1,
      status: "revoked",
      updatedAt: new Date().toISOString(),
    });
    if (this.#isStaleOp(id, mySeq, expectedEntry)) {
      return this.#staleReturnRecord(id, existing, persisted, pairedFallback());
    }
    const installationId =
      input.installationId?.trim() ||
      persisted?.installationId ||
      id;

    const client = new WorkspaceClient({
      workspaceId: id,
      baseUrl: origin,
      token,
      fetchFn: this.#fetchFn,
    });

    let status: WorkspaceConnectionStatus = "connected";
    let identity: VerifiedIdentity;

    try {
      identity = await this.#verifyTokenIdentity(client, tokenHash, {
        defaultMemberId: input.memberId?.trim() ?? "",
        defaultRole: input.memberRole ?? "viewer",
        explicitRole: input.memberRole,
        defaultTokenId: input.tokenId ?? null,
        previousSameToken:
          existing && existing.tokenHash === tokenHash
            ? existing.record
            : undefined,
      });
    } catch (err) {
      if (
        err instanceof WorkspaceActionError &&
        isAuthRejectionStatus(err.status)
      ) {
        if (this.#isStaleOp(id, mySeq, expectedEntry)) {
          return this.#staleReturnRecord(
            id,
            existing,
            persisted,
            pairedFallback(),
          );
        }
        status = "revoked";
        const prevRecord = existing?.record ?? persisted;
        const generation = prevRecord ? prevRecord.generation + 1 : 1;
        if (prevRecord) {
          this.#emitRevocation({
            workspaceConnectionId: id,
            previousMemberId: prevRecord.memberId,
            previousGeneration: prevRecord.generation,
            newMemberId: null,
            newGeneration: generation,
            reason: "token_revoked",
          });
        }
        const revokedRecord: WorkspaceConnectionRecord = {
          id,
          kind: "paired",
          name: input.name.trim() || id,
          baseUrl: origin,
          installationId,
          memberId: input.memberId?.trim() || prevRecord?.memberId || "",
          memberRole: input.memberRole ?? prevRecord?.memberRole ?? "viewer",
          tokenId: input.tokenId ?? null,
          generation,
          status: "revoked",
          updatedAt: new Date().toISOString(),
        };
        this.#entries.set(id, {
          record: revokedRecord,
          token: null,
          tokenHash: null,
          client: null,
        });
        await this.#persistRecord(revokedRecord);
        return revokedRecord;
      }

      status = "offline";
      identity = {
        memberId:
          input.memberId?.trim() ||
          existing?.record.memberId ||
          persisted?.memberId ||
          `member-${tokenHash.slice(0, 12)}`,
        memberRole:
          input.memberRole ??
          existing?.record.memberRole ??
          persisted?.memberRole ??
          "viewer",
        tokenId: input.tokenId ?? existing?.record.tokenId ?? null,
      };
    }

    if (this.#isStaleOp(id, mySeq, expectedEntry)) {
      return this.#staleReturnRecord(id, existing, persisted, pairedFallback());
    }
    if (options?.expectedSeq !== undefined) {
      const current = this.#entries.get(id);
      if (
        !current ||
        current.record.status === "revoked" ||
        current.tokenHash !== tokenHash
      ) {
        return this.#staleReturnRecord(
          id,
          existing,
          persisted,
          pairedFallback(),
        );
      }
    }

    const prevRecord = existing?.record ?? persisted;
    const prevTokenHash = existing?.tokenHash ?? null;
    const tokenChanged =
      prevTokenHash !== null && prevTokenHash !== tokenHash;
    const memberSwapped =
      prevRecord !== null &&
      prevRecord.memberId !== "" &&
      identity.memberId !== "" &&
      prevRecord.memberId !== identity.memberId;

    const generation =
      prevRecord && (tokenChanged || memberSwapped)
        ? prevRecord.generation + 1
        : (prevRecord?.generation ?? 1);

    if (prevRecord && (tokenChanged || memberSwapped)) {
      this.#emitRevocation({
        workspaceConnectionId: id,
        previousMemberId: prevRecord.memberId,
        previousGeneration: prevRecord.generation,
        newMemberId: identity.memberId,
        newGeneration: generation,
        reason: memberSwapped ? "principal_swap" : "token_changed",
      });
    }

    const record: WorkspaceConnectionRecord = {
      id,
      kind: "paired",
      name: input.name.trim() || id,
      baseUrl: origin,
      installationId,
      memberId: identity.memberId,
      memberRole: identity.memberRole,
      tokenId: identity.tokenId,
      generation,
      status,
      updatedAt: new Date().toISOString(),
    };
    this.#entries.set(id, {
      record,
      token,
      tokenHash,
      client,
    });
    await this.#persistRecord(record);
    return record;
  }

  async syncPairedWorkspaces(
    workspaces: readonly PairedConnectionInput[],
  ): Promise<WorkspaceConnectionRecord[]> {
    const incomingIds = new Set(workspaces.map((w) => w.id.trim()));
    for (const [id, entry] of this.#entries.entries()) {
      if (entry.record.kind === "paired" && !incomingIds.has(id)) {
        await this.unpairWorkspace(id);
      }
    }
    const results: WorkspaceConnectionRecord[] = [];
    for (const ws of workspaces) {
      results.push(await this.connectPaired(ws));
    }
    return results;
  }

  async unpairWorkspace(connectionId: string): Promise<void> {
    const mySeq = this.#bumpSeq(connectionId);
    const existing = this.#entries.get(connectionId);
    const persisted = existing?.record ?? (await this.#store?.getConnection(connectionId)) ?? null;
    if (this.#isStaleOp(connectionId, mySeq)) return;
    if (!existing && !persisted) return;

    const prevRecord = existing?.record ?? persisted!;
    const nextGen = prevRecord.generation + 1;
    this.#emitRevocation({
      workspaceConnectionId: connectionId,
      previousMemberId: prevRecord.memberId,
      previousGeneration: prevRecord.generation,
      newMemberId: null,
      newGeneration: nextGen,
      reason: "unpaired",
    });

    const revokedRecord: WorkspaceConnectionRecord = {
      ...prevRecord,
      tokenId: null,
      generation: nextGen,
      status: "revoked",
      updatedAt: new Date().toISOString(),
    };
    this.#entries.set(connectionId, {
      record: revokedRecord,
      token: null,
      tokenHash: null,
      client: null,
    });
    await this.#persistRecord(revokedRecord);
  }

  async markOffline(
    connectionId: string,
    options?: { readonly clearToken?: boolean | undefined },
  ): Promise<WorkspaceConnectionRecord | null> {
    const mySeq = this.#bumpSeq(connectionId);
    const existing = this.#entries.get(connectionId);
    const persisted =
      existing?.record ?? (await this.#store?.getConnection(connectionId)) ?? null;
    if (this.#isStaleOp(connectionId, mySeq)) {
      return this.#entries.get(connectionId)?.record ?? null;
    }
    if (!existing && !persisted) return null;

    const base: WorkspaceConnectionRecord = existing?.record ?? {
      ...persisted!,
      tokenId: null,
    };
    if (base.status === "revoked") {
      return base;
    }
    const clearToken = options?.clearToken === true;
    const offlineRecord: WorkspaceConnectionRecord = {
      ...base,
      status: "offline",
      updatedAt: new Date().toISOString(),
    };
    this.#entries.set(connectionId, {
      record: offlineRecord,
      token: clearToken ? null : (existing?.token ?? null),
      tokenHash: clearToken ? null : (existing?.tokenHash ?? null),
      client: null,
    });
    await this.#persistRecord(offlineRecord);
    return offlineRecord;
  }

  async refreshConnection(
    connectionId: string,
  ): Promise<WorkspaceConnectionRecord | null> {
    const expectedSeq = this.#currentSeq(connectionId);
    const entry = this.#entries.get(connectionId);
    if (!entry) return null;
    if (!entry.token || entry.record.status === "revoked") {
      return entry.record;
    }
    if (entry.record.kind === "local") {
      await this.connectLocal(
        {
          baseUrl: entry.record.baseUrl,
          name: entry.record.name,
          installationId: entry.record.installationId,
          personalToken: entry.token,
          tokenId: entry.record.tokenId,
          memberId: entry.record.memberId,
        },
        { expectedSeq, expectedEntry: entry },
      );
      return this.#entries.get(connectionId)?.record ?? null;
    }
    await this.connectPaired(
      {
        id: entry.record.id,
        name: entry.record.name,
        baseUrl: entry.record.baseUrl,
        token: entry.token,
        installationId: entry.record.installationId,
        memberId: entry.record.memberId,
        memberRole: entry.record.memberRole,
        tokenId: entry.record.tokenId,
      },
      { expectedSeq, expectedEntry: entry },
    );
    return this.#entries.get(connectionId)?.record ?? null;
  }

  async reconcileToolReceipt(
    connectionId: string,
    retryKey: string,
    options?: {
      readonly actorKind?: "user" | "agent" | undefined;
      readonly agentId?: string | null | undefined;
      readonly runId?: string | null | undefined;
      readonly actionPrefix?: string | undefined;
      readonly maxPages?: number | undefined;
    },
  ): Promise<ReceiptReconciliationResult> {
    const entry = this.#entries.get(connectionId);
    if (!entry || entry.record.status !== "connected" || !entry.client) {
      return {
        status: "unknown_outcome",
        errorMessage: `Workspace connection "${connectionId}" is unavailable for receipt reconciliation`,
      };
    }

    const isAgentActor = options?.actorKind === "agent";
    let lookup: {
      readonly receiptId: string;
      readonly retryKeyHash: string;
    };
    let auditActorKind: "user" | "agent";
    let auditActorId: string;

    if (isAgentActor) {
      const agentId = options?.agentId?.trim() ?? "";
      const runId = options?.runId?.trim() ?? "";
      if (!agentId || !runId) {
        return {
          status: "unknown_outcome",
          errorMessage:
            "Missing agentId or runId required to compute paired agent receipt hash",
        };
      }
      lookup = computeAgentReceiptLookupHashes(agentId, retryKey, runId);
      auditActorKind = "agent";
      auditActorId = agentId;
    } else {
      const { memberId, tokenId } = entry.record;
      if (!memberId || !tokenId) {
        return {
          status: "unknown_outcome",
          errorMessage:
            "Missing memberId or tokenId required to compute Personal AI receipt hash",
        };
      }
      lookup = computeReceiptLookupHashes(memberId, tokenId, retryKey);
      auditActorKind = "user";
      auditActorId = memberId;
    }

    const { receiptId, retryKeyHash } = lookup;
    const maxPages = Math.max(1, options?.maxPages ?? 3);
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      let page: {
        rows?: Array<{
          id?: unknown;
          action?: unknown;
          at?: unknown;
          outcome?: unknown;
          retryKeyHash?: unknown;
          records?: unknown;
        }>;
        next?: unknown;
      };
      try {
        page = await entry.client.callAction("workspace.audit.list", {
          actorKind: auditActorKind,
          actorId: auditActorId,
          ...(isAgentActor && options?.runId ? { runId: options.runId } : {}),
          limit: 100,
          ...(options?.actionPrefix
            ? { actionPrefix: options.actionPrefix }
            : {}),
          ...(cursor ? { cursor } : {}),
        });
      } catch (err) {
        if (err instanceof WorkspaceActionError && err.status === 403) {
          return {
            status: "unknown_outcome",
            errorMessage:
              "Workspace audit reconciliation requires audit:read permission",
          };
        }
        return {
          status: "unknown_outcome",
          errorMessage:
            err instanceof Error
              ? err.message
              : "Failed to query workspace audit log",
        };
      }

      const rows = Array.isArray(page?.rows) ? page.rows : [];
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        if (row.id === receiptId && row.outcome === "ok") {
          return {
            status: "succeeded",
            receipt: {
              auditEntryId: row.id,
              action: typeof row.action === "string" ? row.action : null,
              at: typeof row.at === "string" ? row.at : null,
              outcome: "ok",
              records: Array.isArray(row.records) ? row.records : [],
            },
            errorMessage: null,
          };
        }
        if (
          typeof row.id === "string" &&
          row.id.startsWith("f:") &&
          row.retryKeyHash === retryKeyHash
        ) {
          const outcome =
            typeof row.outcome === "string" ? row.outcome : "ERROR";
          return {
            status: "failed",
            receipt: {
              auditEntryId: row.id,
              action: typeof row.action === "string" ? row.action : null,
              at: typeof row.at === "string" ? row.at : null,
              outcome,
            },
            errorMessage: `Upstream action failed with outcome ${outcome}`,
          };
        }
      }

      if (typeof page?.next === "string" && page.next.length > 0) {
        cursor = page.next;
      } else {
        break;
      }
    }

    return {
      status: "unknown_outcome",
      errorMessage: "No matching audit receipt found for retryKey",
    };
  }
}
