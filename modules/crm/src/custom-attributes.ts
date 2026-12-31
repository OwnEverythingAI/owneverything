import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import {
  CrmAttributeArchive,
  CrmAttributeConfig,
  CrmAttributeCreate,
  CrmAttributeDefinition,
  CrmAttributeList,
  CrmAttributeUpdate,
  CrmCustomRecord,
  CrmCustomRecordCreate,
  CrmCustomRecordGet,
  CrmCustomRecordList,
  CrmCustomRecordPage,
  CrmCustomRecordUpdate,
  CrmFilterGroup,
  CrmFilterRule,
  CrmObject,
  CrmObjectArchive,
  CrmObjectCreate,
  CrmObjectList,
  CrmObjectUpdate,
  CrmRecordBulkUpdate,
  CrmRecordBulkUpdateResult,
  CrmSchemaGetInput,
  CrmSchemaSnapshot,
  CrmSlug,
  CrmSortSpec,
  CrmTargetKind,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  isWorkspaceMember,
  requireWorkspaceMember,
  touchRecord,
  type ActionContext,
  type DbExecutor,
  type ServerPlugin,
} from "@owneverything/core";
import {
  companyProfiles,
  contactProfiles,
  crmAttributeDefinitions,
  crmAttributeValues,
  crmCustomRecords,
  crmLists,
  crmObjects,
  deals,
} from "./schema.ts";
import { SYSTEM_OBJECT_IDS } from "./records.ts";
import {
  iso,
  literal,
  publishChanged,
  requireCrmReader,
  requireTargetPermission,
  slugify,
  stale,
} from "./shared.ts";

export type CrmObjectRow = typeof crmObjects.$inferSelect;
export type CrmAttributeRow = typeof crmAttributeDefinitions.$inferSelect;
export type CrmTargetKindType = z.infer<typeof CrmTargetKind>;

const SYSTEM_EPOCH = new Date("2026-01-01T00:00:00.000Z");

export const SYSTEM_OBJECTS_SPEC = [
  {
    id: SYSTEM_OBJECT_IDS.company,
    slug: "company",
    name: "Companies",
    singularName: "Company",
    pluralName: "Companies",
    icon: "buildings",
  },
  {
    id: SYSTEM_OBJECT_IDS.contact,
    slug: "contact",
    name: "Contacts",
    singularName: "Contact",
    pluralName: "Contacts",
    icon: "users",
  },
  {
    id: SYSTEM_OBJECT_IDS.deal,
    slug: "deal",
    name: "Deals",
    singularName: "Deal",
    pluralName: "Deals",
    icon: "currency-dollar",
  },
] as const;

const SYSTEM_BY_ID = new Map<string, (typeof SYSTEM_OBJECTS_SPEC)[number]>(
  SYSTEM_OBJECTS_SPEC.map((s) => [s.id, s]),
);
const RESERVED_OBJECT_SLUGS = new Set([
  "company",
  "contact",
  "deal",
  "list",
  "custom_record",
]);

function toCrmObject(row: {
  id: string;
  slug: string;
  name: string;
  singularName: string;
  pluralName: string;
  icon: string | null;
  isSystem: boolean;
  archivedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return CrmObject.parse({
    id: row.id,
    slug: row.slug,
    name: row.name,
    singularName: row.singularName,
    pluralName: row.pluralName,
    icon: row.icon,
    isSystem: row.isSystem,
    archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });
}

export function toCrmAttribute(row: CrmAttributeRow) {
  return CrmAttributeDefinition.parse({
    id: row.id,
    scopeKind: row.scopeKind,
    scopeId: row.scopeId,
    key: row.key,
    label: row.label,
    type: row.type,
    config: row.config,
    required: row.required,
    position: row.position,
    archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });
}

/**
 * Lists system + custom objects in memory without writing inside read transactions.
 */
export async function listCrmObjects(
  tx: DbExecutor,
  organizationId: string,
  includeArchived = false,
) {
  const rows = await tx
    .select()
    .from(crmObjects)
    .where(eq(crmObjects.organizationId, organizationId))
    .orderBy(crmObjects.createdAt, crmObjects.slug);

  const byId = new Map(rows.map((r) => [r.id, r]));
  const combined: ReturnType<typeof toCrmObject>[] = [];

  for (const sys of SYSTEM_OBJECTS_SPEC) {
    const stored = byId.get(sys.id);
    const obj = stored
      ? toCrmObject(stored)
      : toCrmObject({
          ...sys,
          isSystem: true,
          archivedAt: null,
          version: 1,
          createdAt: SYSTEM_EPOCH,
          updatedAt: SYSTEM_EPOCH,
        });
    if (includeArchived || !obj.archivedAt) combined.push(obj);
  }

  for (const row of rows) {
    if (SYSTEM_BY_ID.has(row.id)) continue;
    const obj = toCrmObject(row);
    if (includeArchived || !obj.archivedAt) combined.push(obj);
  }

  return combined;
}

/**
 * Materializes a builtin system object row in `crm_objects` inside a write tx
 * so FKs or custom attribute scopes referencing its UUID always have a row.
 */
export async function ensureSystemObject(
  tx: DbExecutor,
  organizationId: string,
  objectId: string,
) {
  const sys = SYSTEM_BY_ID.get(objectId);
  if (!sys) return false;
  await tx
    .insert(crmObjects)
    .values({
      organizationId,
      id: sys.id,
      slug: sys.slug,
      name: sys.name,
      singularName: sys.singularName,
      pluralName: sys.pluralName,
      icon: sys.icon,
      isSystem: true,
      archivedAt: null,
      version: 1,
      createdAt: SYSTEM_EPOCH,
      updatedAt: SYSTEM_EPOCH,
    })
    .onConflictDoNothing();
  return true;
}

export async function loadAttributeDefinitions(
  tx: DbExecutor,
  organizationId: string,
  scopeKind: "object" | "list",
  scopeId: string,
  includeArchived = false,
): Promise<CrmAttributeRow[]> {
  return tx
    .select()
    .from(crmAttributeDefinitions)
    .where(
      and(
        eq(crmAttributeDefinitions.organizationId, organizationId),
        eq(crmAttributeDefinitions.scopeKind, scopeKind),
        eq(crmAttributeDefinitions.scopeId, scopeId),
        includeArchived ? undefined : isNull(crmAttributeDefinitions.archivedAt),
      ),
    )
    .orderBy(crmAttributeDefinitions.position, crmAttributeDefinitions.createdAt);
}

async function validateRecordRefExists(
  tx: DbExecutor,
  organizationId: string,
  targetKind: CrmTargetKindType,
  targetId: string,
): Promise<boolean> {
  if (targetKind === "company") {
    const [row] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(
        and(eq(companies.organizationId, organizationId), eq(companies.id, targetId)),
      );
    return !!row;
  }
  if (targetKind === "contact") {
    const [row] = await tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(eq(contacts.organizationId, organizationId), eq(contacts.id, targetId)),
      );
    return !!row;
  }
  if (targetKind === "deal") {
    const [row] = await tx
      .select({ id: deals.id })
      .from(deals)
      .where(
        and(eq(deals.organizationId, organizationId), eq(deals.id, targetId)),
      );
    return !!row;
  }
  const [row] = await tx
    .select({ id: crmCustomRecords.id })
    .from(crmCustomRecords)
    .where(
      and(
        eq(crmCustomRecords.organizationId, organizationId),
        eq(crmCustomRecords.id, targetId),
      ),
    );
  return !!row;
}

async function coerceSingleValue(
  tx: DbExecutor,
  organizationId: string,
  def: CrmAttributeRow,
  rawVal: unknown,
): Promise<unknown> {
  const cfg = CrmAttributeConfig.parse(def.config ?? {});
  switch (def.type) {
    case "text": {
      if (typeof rawVal !== "string")
        throw new ActionError("INVALID_INPUT", `${def.label} must be text`);
      if (rawVal.length > 10000)
        throw new ActionError("INVALID_INPUT", `${def.label} exceeds 10000 characters`);
      return rawVal;
    }
    case "url": {
      if (typeof rawVal !== "string")
        throw new ActionError("INVALID_INPUT", `${def.label} must be a URL string`);
      const trimmed = rawVal.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new ActionError("INVALID_INPUT", `${def.label} must be a valid URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        throw new ActionError(
          "INVALID_INPUT",
          `${def.label} URL must use http: or https:`,
        );
      return trimmed;
    }
    case "email": {
      if (typeof rawVal !== "string")
        throw new ActionError("INVALID_INPUT", `${def.label} must be an email string`);
      const parsed = z.email().max(320).safeParse(rawVal.trim());
      if (!parsed.success)
        throw new ActionError("INVALID_INPUT", `${def.label} must be a valid email`);
      return parsed.data.toLowerCase();
    }
    case "member": {
      if (typeof rawVal !== "string" || !rawVal.trim())
        throw new ActionError("INVALID_INPUT", `${def.label} must be a workspace member ID`);
      const memberId = rawVal.trim();
      if (!(await isWorkspaceMember(tx, organizationId, memberId)))
        throw new ActionError("INVALID_INPUT", `${def.label} must reference a current workspace member`);
      return memberId;
    }
    case "number":
    case "currency": {
      const n =
        typeof rawVal === "number"
          ? rawVal
          : typeof rawVal === "string" && rawVal.trim() !== ""
            ? Number(rawVal)
            : Number.NaN;
      if (!Number.isFinite(n))
        throw new ActionError("INVALID_INPUT", `${def.label} must be a finite number`);
      return n;
    }
    case "select": {
      if (typeof rawVal !== "string")
        throw new ActionError("INVALID_INPUT", `${def.label} must be an option ID`);
      const options = cfg.options ?? [];
      if (!options.some((o) => o.id === rawVal))
        throw new ActionError(
          "INVALID_INPUT",
          `${def.label} has invalid option "${rawVal}"`,
        );
      return rawVal;
    }
    case "multi_select": {
      if (!Array.isArray(rawVal) || rawVal.some((v) => typeof v !== "string"))
        throw new ActionError(
          "INVALID_INPUT",
          `${def.label} must be an array of option IDs`,
        );
      const validIds = new Set((cfg.options ?? []).map((o) => o.id));
      const deduped: string[] = [];
      for (const item of rawVal as string[]) {
        if (!validIds.has(item))
          throw new ActionError(
            "INVALID_INPUT",
            `${def.label} has invalid option "${item}"`,
          );
        if (!deduped.includes(item)) deduped.push(item);
      }
      return deduped;
    }
    case "date": {
      if (typeof rawVal !== "string")
        throw new ActionError("INVALID_INPUT", `${def.label} must be an ISO date string`);
      const trimmed = rawVal.trim();
      if (
        !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(trimmed) ||
        Number.isNaN(Date.parse(trimmed))
      )
        throw new ActionError("INVALID_INPUT", `${def.label} must be a valid ISO date`);
      return trimmed;
    }
    case "checkbox": {
      if (typeof rawVal !== "boolean")
        throw new ActionError("INVALID_INPUT", `${def.label} must be a boolean`);
      return rawVal;
    }
    case "record_ref": {
      if (typeof rawVal !== "string" || !z.uuid().safeParse(rawVal).success)
        throw new ActionError("INVALID_INPUT", `${def.label} must be a valid record UUID`);
      const targetKind = cfg.targetKind ?? "custom_record";
      if (!(await validateRecordRefExists(tx, organizationId, targetKind, rawVal)))
        throw new ActionError(
          "INVALID_INPUT",
          `${def.label} references a record not available in this workspace`,
        );
      return rawVal;
    }
    default:
      throw new ActionError("INVALID_INPUT", `Unsupported attribute type: ${def.type}`);
  }
}

/**
 * Validates and coerces `patch` against active definitions for `(scopeKind, scopeId)`,
 * merging over `existing` (omitted keys stay; `null`/`undefined` removes the key).
 */
export async function validateAndMergeCustomAttributes(
  tx: DbExecutor,
  organizationId: string,
  scopeKind: "object" | "list",
  scopeId: string,
  existing: Record<string, unknown>,
  patch: Record<string, unknown> | undefined,
  options: { enforceRequired?: boolean } = {},
): Promise<{
  merged: Record<string, unknown>;
  allDefs: CrmAttributeRow[];
}> {
  const allDefs = await loadAttributeDefinitions(
    tx,
    organizationId,
    scopeKind,
    scopeId,
    true,
  );
  const byKey = new Map(allDefs.map((d) => [d.key, d]));
  const merged: Record<string, unknown> = { ...existing };

  if (patch !== undefined) {
    for (const [key, rawVal] of Object.entries(patch)) {
      const def = byKey.get(key);
      if (!def)
        throw new ActionError("INVALID_INPUT", `Unknown custom attribute: ${key}`);
      if (def.archivedAt !== null) {
        if (rawVal === null || rawVal === undefined) {
          delete merged[key];
          continue;
        }
        if (JSON.stringify(rawVal) === JSON.stringify(existing[key])) {
          continue;
        }
        throw new ActionError(
          "INVALID_INPUT",
          `Custom attribute "${key}" is archived`,
        );
      }
      if (rawVal === null || rawVal === undefined) {
        if (def.required)
          throw new ActionError(
            "INVALID_INPUT",
            `Attribute "${def.label}" is required`,
          );
        delete merged[key];
      } else {
        merged[key] = await coerceSingleValue(tx, organizationId, def, rawVal);
      }
    }
  }

  if (options.enforceRequired) {
    for (const def of allDefs) {
      if (def.archivedAt === null && def.required) {
        if (merged[def.key] === undefined || merged[def.key] === null)
          throw new ActionError(
            "INVALID_INPUT",
            `Attribute "${def.label}" is required`,
          );
      }
    }
  }

  return { merged, allDefs };
}

/**
 * Synchronously updates `crm_attribute_values` index rows for a record inside
 * the caller's DB transaction.
 */
export async function syncAttributeValues(
  tx: DbExecutor,
  organizationId: string,
  targetKind: CrmTargetKindType | "list_entry",
  targetId: string,
  defs: readonly CrmAttributeRow[],
  attrs: Record<string, unknown>,
) {
  await tx
    .delete(crmAttributeValues)
    .where(
      and(
        eq(crmAttributeValues.organizationId, organizationId),
        eq(crmAttributeValues.targetKind, targetKind),
        eq(crmAttributeValues.targetId, targetId),
      ),
    );

  const byKey = new Map(defs.map((d) => [d.key, d]));
  const rows: Array<typeof crmAttributeValues.$inferInsert> = [];

  for (const [key, val] of Object.entries(attrs)) {
    if (val === null || val === undefined) continue;
    const def = byKey.get(key);
    if (!def) continue;

    const base = {
      organizationId,
      targetKind,
      targetId,
      attributeId: def.id,
      valueOrder: 0,
      textVal: null as string | null,
      numVal: null as number | null,
      dateVal: null as Date | null,
      boolVal: null as boolean | null,
      refVal: null as string | null,
      refKind: null as string | null,
    };

    switch (def.type) {
      case "text":
      case "url":
      case "email":
      case "member":
      case "select":
        rows.push({ ...base, textVal: String(val) });
        break;
      case "multi_select":
        if (Array.isArray(val)) {
          val.forEach((item, idx) => {
            rows.push({
              ...base,
              valueOrder: idx,
              textVal: String(item),
            });
          });
        }
        break;
      case "number":
      case "currency":
        rows.push({ ...base, numVal: Number(val) });
        break;
      case "date": {
        const dt = new Date(String(val));
        if (!Number.isNaN(dt.getTime())) {
          rows.push({ ...base, dateVal: dt, textVal: String(val) });
        }
        break;
      }
      case "checkbox":
        rows.push({ ...base, boolVal: Boolean(val) });
        break;
      case "record_ref": {
        const cfg = CrmAttributeConfig.parse(def.config ?? {});
        rows.push({
          ...base,
          refVal: String(val),
          refKind: cfg.targetKind ?? "custom_record",
        });
        break;
      }
    }
  }

  if (rows.length) {
    await tx.insert(crmAttributeValues).values(rows);
  }
}

export interface BuiltinFieldSpec {
  readonly column: AnyColumn | SQL;
  readonly kind: "text" | "number" | "date" | "boolean" | "uuid";
  readonly allowed?: boolean;
}

export interface FilterSortContext {
  readonly organizationId: string;
  readonly targetKind: CrmTargetKindType | "list_entry";
  readonly targetIdColumn: AnyColumn;
  readonly builtinFields: Record<string, BuiltinFieldSpec>;
  readonly attributeDefs: readonly CrmAttributeRow[];
  readonly resolveAttrScope?: (def: CrmAttributeRow) => {
    targetKind: CrmTargetKindType | "list_entry";
    targetIdColumn: AnyColumn;
  };
}

function resolveAttrDef(
  defs: readonly CrmAttributeRow[],
  rawField: string,
): CrmAttributeRow | undefined {
  const key = rawField.startsWith("attr:") ? rawField.slice(5) : rawField;
  return defs.find((d) => d.key === key);
}

function coerceBuiltinScalar(
  field: string,
  kind: BuiltinFieldSpec["kind"],
  val: unknown,
): string | number | boolean {
  switch (kind) {
    case "uuid": {
      if (typeof val !== "string" || !z.uuid().safeParse(val).success) {
        throw new ActionError("INVALID_INPUT", `Invalid UUID filter for ${field}`);
      }
      return val;
    }
    case "number": {
      const n =
        typeof val === "number"
          ? val
          : typeof val === "string" && val.trim() !== ""
            ? Number(val)
            : Number.NaN;
      if (!Number.isFinite(n)) {
        throw new ActionError("INVALID_INPUT", `Invalid numeric filter for ${field}`);
      }
      return n;
    }
    case "date": {
      if (typeof val !== "string" && typeof val !== "number") {
        throw new ActionError("INVALID_INPUT", `Invalid date filter for ${field}`);
      }
      const str = String(val).trim();
      const d = new Date(str);
      if (!str || Number.isNaN(d.getTime())) {
        throw new ActionError("INVALID_INPUT", `Invalid date filter for ${field}`);
      }
      return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : d.toISOString();
    }
    case "boolean": {
      if (typeof val === "boolean") return val;
      if (val === "true") return true;
      if (val === "false") return false;
      throw new ActionError("INVALID_INPUT", `Invalid boolean filter for ${field}`);
    }
    case "text":
      return String(val);
  }
}

function builtinFilterSql(
  spec: BuiltinFieldSpec,
  rule: z.infer<typeof CrmFilterRule>,
): SQL {
  if (spec.allowed === false) return sql`false`;
  const col = spec.column;
  const val = rule.value;
  switch (rule.operator) {
    case "is_empty":
      return spec.kind === "text"
        ? or(isNull(col), sql`${col} = ''`)!
        : isNull(col);
    case "is_not_empty":
      return spec.kind === "text"
        ? and(isNotNull(col), sql`${col} <> ''`)!
        : isNotNull(col);
    case "eq": {
      if (val === null || val === undefined) return isNull(col);
      const coerced = coerceBuiltinScalar(rule.field, spec.kind, val);
      return sql`${col} = ${coerced}`;
    }
    case "neq": {
      if (val === null || val === undefined) return isNotNull(col);
      const coerced = coerceBuiltinScalar(rule.field, spec.kind, val);
      return sql`(${col} is null or ${col} <> ${coerced})`;
    }
    case "contains": {
      if (spec.kind !== "text") {
        throw new ActionError(
          "INVALID_INPUT",
          `Operator "contains" is only supported for text fields, not "${rule.field}"`,
        );
      }
      if (val === null || val === undefined) return sql`false`;
      return ilike(col as AnyColumn, literal(String(val)));
    }
    case "in": {
      if (!Array.isArray(val) || !val.length) return sql`false`;
      const items = val.map((v) => coerceBuiltinScalar(rule.field, spec.kind, v));
      return sql`${col} in (${sql.join(
        items.map((v) => sql`${v}`),
        sql`, `,
      )})`;
    }
    case "gt": {
      if (val === null || val === undefined) return sql`false`;
      if (spec.kind === "uuid" || spec.kind === "boolean") {
        throw new ActionError(
          "INVALID_INPUT",
          `Operator "gt" is not supported for field "${rule.field}"`,
        );
      }
      const coerced = coerceBuiltinScalar(rule.field, spec.kind, val);
      return sql`${col} > ${coerced}`;
    }
    case "lt": {
      if (val === null || val === undefined) return sql`false`;
      if (spec.kind === "uuid" || spec.kind === "boolean") {
        throw new ActionError(
          "INVALID_INPUT",
          `Operator "lt" is not supported for field "${rule.field}"`,
        );
      }
      const coerced = coerceBuiltinScalar(rule.field, spec.kind, val);
      return sql`${col} < ${coerced}`;
    }
  }
}

function coerceFilterScalar(def: CrmAttributeRow, val: unknown): unknown {
  if (val === null || val === undefined) return null;
  switch (def.type) {
    case "number":
    case "currency": {
      const n = Number(val);
      if (!Number.isFinite(n))
        throw new ActionError("INVALID_INPUT", `Invalid numeric filter for ${def.key}`);
      return n;
    }
    case "date": {
      const d = new Date(String(val));
      if (Number.isNaN(d.getTime()))
        throw new ActionError("INVALID_INPUT", `Invalid date filter for ${def.key}`);
      return d.toISOString();
    }
    case "checkbox": {
      if (typeof val === "boolean") return val;
      if (val === "true") return true;
      if (val === "false") return false;
      throw new ActionError("INVALID_INPUT", `Invalid boolean filter for ${def.key}`);
    }
    case "record_ref": {
      if (typeof val !== "string" || !z.uuid().safeParse(val).success)
        throw new ActionError("INVALID_INPUT", `Invalid UUID filter for ${def.key}`);
      return val;
    }
    default:
      return String(val);
  }
}

function filterParamSql(def: CrmAttributeRow, coerced: unknown): SQL {
  if (def.type === "date") {
    return sql`${coerced}::timestamptz`;
  }
  return sql`${coerced}`;
}

function attrValueColumnSql(def: CrmAttributeRow): SQL {
  switch (def.type) {
    case "number":
    case "currency":
      return sql`av.num_val`;
    case "date":
      return sql`av.date_val`;
    case "checkbox":
      return sql`av.bool_val`;
    case "record_ref":
      return sql`av.ref_val`;
    default:
      return sql`av.text_val`;
  }
}

function customAttrFilterSql(
  ctx: FilterSortContext,
  def: CrmAttributeRow,
  rule: z.infer<typeof CrmFilterRule>,
): SQL {
  const scope = ctx.resolveAttrScope?.(def) ?? {
    targetKind: ctx.targetKind,
    targetIdColumn: ctx.targetIdColumn,
  };
  const baseWhere = sql`av.organization_id = ${ctx.organizationId} and av.target_kind = ${scope.targetKind} and av.target_id = ${scope.targetIdColumn} and av.attribute_id = ${def.id}`;
  const col = attrValueColumnSql(def);
  const val = rule.value;

  switch (rule.operator) {
    case "is_empty":
      return sql`not exists (select 1 from ${crmAttributeValues} av where ${baseWhere})`;
    case "is_not_empty":
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere})`;
    case "eq": {
      if (val === null || val === undefined)
        return sql`not exists (select 1 from ${crmAttributeValues} av where ${baseWhere})`;
      const coerced = coerceFilterScalar(def, val);
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and ${col} = ${filterParamSql(def, coerced)})`;
    }
    case "neq": {
      if (val === null || val === undefined)
        return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere})`;
      const coerced = coerceFilterScalar(def, val);
      return sql`not exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and ${col} = ${filterParamSql(def, coerced)})`;
    }
    case "contains": {
      if (val === null || val === undefined) return sql`false`;
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and av.text_val ilike ${literal(String(val))})`;
    }
    case "in": {
      if (!Array.isArray(val) || !val.length) return sql`false`;
      const items = val.map((v) => coerceFilterScalar(def, v));
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and ${col} in (${sql.join(
        items.map((item) => filterParamSql(def, item)),
        sql`, `,
      )}))`;
    }
    case "gt": {
      if (val === null || val === undefined) return sql`false`;
      const coerced = coerceFilterScalar(def, val);
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and ${col} > ${filterParamSql(def, coerced)})`;
    }
    case "lt": {
      if (val === null || val === undefined) return sql`false`;
      const coerced = coerceFilterScalar(def, val);
      return sql`exists (select 1 from ${crmAttributeValues} av where ${baseWhere} and ${col} < ${filterParamSql(def, coerced)})`;
    }
  }
}

export function buildFilterCondition(
  ctx: FilterSortContext,
  group: z.infer<typeof CrmFilterGroup> | undefined,
): SQL | undefined {
  if (!group || !group.rules.length) return undefined;
  const parts = group.rules.map((rule) => {
    const builtin = ctx.builtinFields[rule.field];
    if (builtin && !rule.field.startsWith("attr:")) {
      return builtinFilterSql(builtin, rule);
    }
    const def = resolveAttrDef(ctx.attributeDefs, rule.field);
    if (!def) {
      throw new ActionError("INVALID_INPUT", `Unknown filter field: ${rule.field}`);
    }
    return customAttrFilterSql(ctx, def, rule);
  });
  return group.conjunction === "or" ? or(...parts) : and(...parts);
}

export function buildSortOrder(
  ctx: FilterSortContext,
  sortSpec: z.infer<typeof CrmSortSpec> | undefined,
  defaultOrder: SQL[] = [asc(ctx.targetIdColumn)],
): SQL[] {
  if (!sortSpec) return defaultOrder;
  const builtin = ctx.builtinFields[sortSpec.field];
  if (builtin && !sortSpec.field.startsWith("attr:")) {
    if (builtin.allowed === false) return defaultOrder;
    const expr =
      sortSpec.direction === "desc"
        ? sql`${builtin.column} desc nulls last`
        : sql`${builtin.column} asc nulls last`;
    return [expr, asc(ctx.targetIdColumn)];
  }
  const def = resolveAttrDef(ctx.attributeDefs, sortSpec.field);
  if (!def) {
    throw new ActionError("INVALID_INPUT", `Unknown sort field: ${sortSpec.field}`);
  }
  const scope = ctx.resolveAttrScope?.(def) ?? {
    targetKind: ctx.targetKind,
    targetIdColumn: ctx.targetIdColumn,
  };
  const col = attrValueColumnSql(def);
  const scalarSubquery = sql`(select ${col} from ${crmAttributeValues} av where av.organization_id = ${ctx.organizationId} and av.target_kind = ${scope.targetKind} and av.target_id = ${scope.targetIdColumn} and av.attribute_id = ${def.id} and av.value_order = 0 limit 1)`;
  const expr =
    sortSpec.direction === "desc"
      ? sql`${scalarSubquery} desc nulls last`
      : sql`${scalarSubquery} asc nulls last`;
  return [expr, asc(ctx.targetIdColumn)];
}

export function installCustomObjectsAndAttributes({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const admin = {
    permission: "configuration:publish",
    authorize: async (_: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    },
  };

  actions.register("crm", {
    name: "crm.schema.get",
    description:
      "Return the workspace CRM schema: builtin and custom objects, attribute definitions, and lists.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmSchemaGetInput,
    output: CrmSchemaSnapshot,
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const includeArchived = input.includeArchived ?? false;
      const objects = await listCrmObjects(
        ctx.tx,
        ctx.organizationId,
        includeArchived,
      );
      const attrRows = await ctx.tx
        .select()
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            includeArchived
              ? undefined
              : isNull(crmAttributeDefinitions.archivedAt),
          ),
        )
        .orderBy(
          crmAttributeDefinitions.scopeKind,
          crmAttributeDefinitions.scopeId,
          crmAttributeDefinitions.position,
          crmAttributeDefinitions.createdAt,
        );
      const listRows = await ctx.tx
        .select()
        .from(crmLists)
        .where(
          and(
            eq(crmLists.organizationId, ctx.organizationId),
            includeArchived ? undefined : isNull(crmLists.archivedAt),
          ),
        )
        .orderBy(crmLists.createdAt, crmLists.name);
      return CrmSchemaSnapshot.parse({
        objects,
        attributes: attrRows.map(toCrmAttribute),
        lists: listRows.map((l) => ({
          id: l.id,
          name: l.name,
          slug: l.slug,
          targetKind: l.targetKind,
          targetObjectId: l.targetObjectId,
          description: l.description,
          archivedAt: l.archivedAt ? iso(l.archivedAt) : null,
          version: l.version,
          createdAt: iso(l.createdAt),
          updatedAt: iso(l.updatedAt),
        })),
      });
    },
  });

  actions.register("crm", {
    name: "crm.object.list",
    description: "List builtin and custom CRM objects.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmObjectList,
    output: z.array(CrmObject),
    authorize: requireCrmReader,
    handler: async (input, ctx) =>
      listCrmObjects(ctx.tx, ctx.organizationId, input.includeArchived ?? false),
  });

  actions.register("crm", {
    ...admin,
    name: "crm.object.create",
    description: "Create a zero-DDL custom CRM object.",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmObjectCreate,
    output: CrmObject,
    handler: async (input, ctx) => {
      const baseSlug = input.slug ?? slugify(input.name);
      if (RESERVED_OBJECT_SLUGS.has(baseSlug)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Slug "${baseSlug}" is reserved for builtin CRM entities`,
        );
      }
      let slug = baseSlug;
      if (input.slug) {
        const [existing] = await ctx.tx
          .select({ id: crmObjects.id })
          .from(crmObjects)
          .where(
            and(
              eq(crmObjects.organizationId, ctx.organizationId),
              eq(crmObjects.slug, slug),
            ),
          );
        if (existing)
          throw new ActionError("CONFLICT", `Object slug "${slug}" already exists`);
      } else {
        for (let suffix = 2; suffix < 100; suffix++) {
          const [existing] = await ctx.tx
            .select({ id: crmObjects.id })
            .from(crmObjects)
            .where(
              and(
                eq(crmObjects.organizationId, ctx.organizationId),
                eq(crmObjects.slug, slug),
              ),
            );
          if (!existing && !RESERVED_OBJECT_SLUGS.has(slug)) break;
          slug = `${baseSlug.slice(0, 42)}_${suffix}`;
        }
      }
      CrmSlug.parse(slug);
      const now = new Date();
      const singularName = input.singularName ?? input.name;
      const pluralName =
        input.pluralName ??
        (input.name.endsWith("s") ? input.name : `${input.name}s`);
      const [row] = await ctx.tx
        .insert(crmObjects)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          slug,
          name: input.name,
          singularName,
          pluralName,
          icon: input.icon ?? null,
          isSystem: false,
          archivedAt: null,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return toCrmObject(row!);
    },
  });

  actions.register("crm", {
    ...admin,
    name: "crm.object.update",
    description: "Update a custom CRM object's display names or icon.",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmObjectUpdate,
    output: CrmObject,
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmObjects)
        .where(
          and(eq(crmObjects.organizationId, ctx.organizationId), eq(crmObjects.id, id)),
        )
        .for("update");
      if (!existing || existing.version !== expectedVersion) stale();
      if (existing.isSystem)
        throw new ActionError("INVALID_INPUT", "Builtin system objects cannot be modified");
      const [row] = await ctx.tx
        .update(crmObjects)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.singularName !== undefined
            ? { singularName: input.singularName }
            : {}),
          ...(input.pluralName !== undefined ? { pluralName: input.pluralName } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(and(eq(crmObjects.organizationId, ctx.organizationId), eq(crmObjects.id, id)))
        .returning();
      return toCrmObject(row!);
    },
  });

  actions.register("crm", {
    ...admin,
    name: "crm.object.archive",
    description: "Archive or restore a custom CRM object (system objects cannot be archived).",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmObjectArchive,
    output: CrmObject,
    handler: async (input, ctx) => {
      if (SYSTEM_BY_ID.has(input.id))
        throw new ActionError("INVALID_INPUT", "System objects cannot be archived");
      const [existing] = await ctx.tx
        .select()
        .from(crmObjects)
        .where(
          and(
            eq(crmObjects.organizationId, ctx.organizationId),
            eq(crmObjects.id, input.id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== input.expectedVersion) stale();
      if (existing.isSystem)
        throw new ActionError("INVALID_INPUT", "System objects cannot be archived");
      const archive = input.archived ?? true;
      const now = new Date();
      const [row] = await ctx.tx
        .update(crmObjects)
        .set({
          archivedAt: archive ? now : null,
          version: input.expectedVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(crmObjects.organizationId, ctx.organizationId),
            eq(crmObjects.id, input.id),
          ),
        )
        .returning();
      return toCrmObject(row!);
    },
  });

  actions.register("crm", {
    name: "crm.attribute.list",
    description: "List custom attribute definitions for CRM objects or lists.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmAttributeList,
    output: z.array(CrmAttributeDefinition),
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            input.scopeKind
              ? eq(crmAttributeDefinitions.scopeKind, input.scopeKind)
              : undefined,
            input.scopeId ? eq(crmAttributeDefinitions.scopeId, input.scopeId) : undefined,
            input.includeArchived ? undefined : isNull(crmAttributeDefinitions.archivedAt),
          ),
        )
        .orderBy(
          crmAttributeDefinitions.position,
          crmAttributeDefinitions.createdAt,
        );
      return rows.map(toCrmAttribute);
    },
  });

  actions.register("crm", {
    ...admin,
    name: "crm.attribute.create",
    description:
      "Create a typed custom attribute definition on a builtin/custom object or list without DDL.",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmAttributeCreate,
    output: CrmAttributeDefinition,
    handler: async (input, ctx) => {
      if (input.scopeKind === "object") {
        const isSys = await ensureSystemObject(
          ctx.tx,
          ctx.organizationId,
          input.scopeId,
        );
        if (!isSys) {
          const [obj] = await ctx.tx
            .select({ id: crmObjects.id })
            .from(crmObjects)
            .where(
              and(
                eq(crmObjects.organizationId, ctx.organizationId),
                eq(crmObjects.id, input.scopeId),
              ),
            );
          if (!obj)
            throw new ActionError("NOT_FOUND", "Target CRM object is unavailable");
        }
      } else {
        const [list] = await ctx.tx
          .select({ id: crmLists.id })
          .from(crmLists)
          .where(
            and(
              eq(crmLists.organizationId, ctx.organizationId),
              eq(crmLists.id, input.scopeId),
            ),
          );
        if (!list) throw new ActionError("NOT_FOUND", "Target CRM list is unavailable");
      }

      const key = input.key ?? slugify(input.label, 64);
      const [dup] = await ctx.tx
        .select({ id: crmAttributeDefinitions.id })
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.scopeKind, input.scopeKind),
            eq(crmAttributeDefinitions.scopeId, input.scopeId),
            eq(crmAttributeDefinitions.key, key),
          ),
        );
      if (dup)
        throw new ActionError(
          "CONFLICT",
          `Attribute key "${key}" already exists in this scope`,
        );

      const cfg = input.config ?? {};
      if (
        (input.type === "select" || input.type === "multi_select") &&
        cfg.options
      ) {
        const ids = cfg.options.map((o) => o.id);
        if (new Set(ids).size !== ids.length)
          throw new ActionError("INVALID_INPUT", "Attribute option IDs must be unique");
      }

      let position = input.position;
      if (position === undefined) {
        const [maxPos] = await ctx.tx
          .select({
            max: sql<number>`coalesce(max(${crmAttributeDefinitions.position}), -1)::int`,
          })
          .from(crmAttributeDefinitions)
          .where(
            and(
              eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
              eq(crmAttributeDefinitions.scopeKind, input.scopeKind),
              eq(crmAttributeDefinitions.scopeId, input.scopeId),
            ),
          );
        position = (maxPos?.max ?? -1) + 1;
      }

      const now = new Date();
      const [row] = await ctx.tx
        .insert(crmAttributeDefinitions)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          scopeKind: input.scopeKind,
          scopeId: input.scopeId,
          key,
          label: input.label,
          type: input.type,
          config: cfg,
          required: input.required ?? false,
          position,
          archivedAt: null,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return toCrmAttribute(row!);
    },
  });

  actions.register("crm", {
    ...admin,
    name: "crm.attribute.update",
    description: "Update a custom attribute definition's label, config, required flag, or position.",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmAttributeUpdate,
    output: CrmAttributeDefinition,
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.id, id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== expectedVersion) stale();
      if (
        input.config?.options &&
        (existing.type === "select" || existing.type === "multi_select")
      ) {
        const ids = input.config.options.map((o) => o.id);
        if (new Set(ids).size !== ids.length)
          throw new ActionError("INVALID_INPUT", "Attribute option IDs must be unique");
      }
      const [row] = await ctx.tx
        .update(crmAttributeDefinitions)
        .set({
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.config !== undefined ? { config: input.config } : {}),
          ...(input.required !== undefined ? { required: input.required } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.id, id),
          ),
        )
        .returning();
      return toCrmAttribute(row!);
    },
  });

  actions.register("crm", {
    ...admin,
    name: "crm.attribute.archive",
    description: "Archive or restore a custom attribute definition; existing values are preserved.",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    input: CrmAttributeArchive,
    output: CrmAttributeDefinition,
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmAttributeDefinitions)
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.id, input.id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== input.expectedVersion) stale();
      const archive = input.archived ?? true;
      const now = new Date();
      const [row] = await ctx.tx
        .update(crmAttributeDefinitions)
        .set({
          archivedAt: archive ? now : null,
          version: input.expectedVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(crmAttributeDefinitions.organizationId, ctx.organizationId),
            eq(crmAttributeDefinitions.id, input.id),
          ),
        )
        .returning();
      return toCrmAttribute(row!);
    },
  });

  async function resolveCustomObject(
    tx: DbExecutor,
    organizationId: string,
    objectId?: string,
    objectSlug?: string,
  ) {
    if (!objectId && !objectSlug)
      throw new ActionError("INVALID_INPUT", "Specify objectId or objectSlug");
    const [obj] = await tx
      .select()
      .from(crmObjects)
      .where(
        and(
          eq(crmObjects.organizationId, organizationId),
          objectId ? eq(crmObjects.id, objectId) : eq(crmObjects.slug, objectSlug!),
        ),
      );
    if (!obj || obj.isSystem)
      throw new ActionError("NOT_FOUND", "Custom object is unavailable");
    return obj;
  }

  actions.register("crm", {
    name: "crm.record.create",
    description: "Create a record on a custom CRM object.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmCustomRecordCreate,
    output: CrmCustomRecord,
    touches: (_, r) => [{ module: "crm", type: "custom-record", id: r.id }],
    handler: async (input, ctx) => {
      const obj = await resolveCustomObject(
        ctx.tx,
        ctx.organizationId,
        input.objectId,
        input.objectSlug,
      );
      if (obj.archivedAt)
        throw new ActionError("CONFLICT", "Cannot create records on an archived object");
      const { merged, allDefs } = await validateAndMergeCustomAttributes(
        ctx.tx,
        ctx.organizationId,
        "object",
        obj.id,
        {},
        input.attributes ?? {},
        { enforceRequired: true },
      );
      const now = new Date();
      const id = randomUUID();
      const [row] = await ctx.tx
        .insert(crmCustomRecords)
        .values({
          organizationId: ctx.organizationId,
          id,
          objectId: obj.id,
          title: input.title,
          attributes: merged,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await syncAttributeValues(
        ctx.tx,
        ctx.organizationId,
        "custom_record",
        id,
        allDefs,
        merged,
      );
      await publishChanged(bus, ctx, "record", { id, version: 1 }, { objectId: obj.id });
      return CrmCustomRecord.parse({
        id: row!.id,
        objectId: row!.objectId,
        objectSlug: obj.slug,
        title: row!.title,
        attributes: row!.attributes,
        version: row!.version,
        createdAt: iso(row!.createdAt),
        updatedAt: iso(row!.updatedAt),
      });
    },
  });

  actions.register("crm", {
    name: "crm.record.update",
    description: "Update a custom CRM record with optimistic concurrency.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmCustomRecordUpdate,
    output: CrmCustomRecord,
    touches: (_, r) => [{ module: "crm", type: "custom-record", id: r.id }],
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(crmCustomRecords)
        .where(
          and(
            eq(crmCustomRecords.organizationId, ctx.organizationId),
            eq(crmCustomRecords.id, id),
          ),
        )
        .for("update");
      if (!existing || existing.version !== expectedVersion) stale();
      const [obj] = await ctx.tx
        .select()
        .from(crmObjects)
        .where(
          and(
            eq(crmObjects.organizationId, ctx.organizationId),
            eq(crmObjects.id, existing.objectId),
          ),
        );
      if (!obj) throw new ActionError("NOT_FOUND", "Custom object is unavailable");
      const { merged, allDefs } = await validateAndMergeCustomAttributes(
        ctx.tx,
        ctx.organizationId,
        "object",
        obj.id,
        existing.attributes,
        input.attributes,
      );
      const [row] = await ctx.tx
        .update(crmCustomRecords)
        .set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.attributes !== undefined ? { attributes: merged } : {}),
          version: expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(crmCustomRecords.organizationId, ctx.organizationId),
            eq(crmCustomRecords.id, id),
          ),
        )
        .returning();
      if (input.attributes !== undefined) {
        await syncAttributeValues(
          ctx.tx,
          ctx.organizationId,
          "custom_record",
          id,
          allDefs,
          merged,
        );
      }
      await publishChanged(bus, ctx, "record", { id, version: row!.version }, {
        objectId: obj.id,
      });
      return CrmCustomRecord.parse({
        id: row!.id,
        objectId: row!.objectId,
        objectSlug: obj.slug,
        title: row!.title,
        attributes: row!.attributes,
        version: row!.version,
        createdAt: iso(row!.createdAt),
        updatedAt: iso(row!.updatedAt),
      });
    },
  });

  actions.register("crm", {
    name: "crm.record.get",
    description: "Read a single custom CRM record.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmCustomRecordGet,
    output: CrmCustomRecord,
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select({
          record: crmCustomRecords,
          objectSlug: crmObjects.slug,
        })
        .from(crmCustomRecords)
        .innerJoin(
          crmObjects,
          and(
            eq(crmObjects.organizationId, crmCustomRecords.organizationId),
            eq(crmObjects.id, crmCustomRecords.objectId),
          ),
        )
        .where(
          and(
            eq(crmCustomRecords.organizationId, ctx.organizationId),
            eq(crmCustomRecords.id, input.id),
          ),
        );
      if (!row) throw new ActionError("NOT_FOUND", "CRM record is unavailable");
      return CrmCustomRecord.parse({
        id: row.record.id,
        objectId: row.record.objectId,
        objectSlug: row.objectSlug,
        title: row.record.title,
        attributes: row.record.attributes,
        version: row.record.version,
        createdAt: iso(row.record.createdAt),
        updatedAt: iso(row.record.updatedAt),
      });
    },
  });

  actions.register("crm", {
    name: "crm.record.list",
    description: "List custom CRM records with server-side filtering, sorting, and pagination.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: CrmCustomRecordList,
    output: CrmCustomRecordPage,
    authorize: requireCrmReader,
    handler: async (input, ctx) => {
      const obj = await resolveCustomObject(
        ctx.tx,
        ctx.organizationId,
        input.objectId,
        input.objectSlug,
      );
      const defs = await loadAttributeDefinitions(
        ctx.tx,
        ctx.organizationId,
        "object",
        obj.id,
        true,
      );
      const fsCtx: FilterSortContext = {
        organizationId: ctx.organizationId,
        targetKind: "custom_record",
        targetIdColumn: crmCustomRecords.id,
        builtinFields: {
          title: { column: crmCustomRecords.title, kind: "text" },
          createdAt: { column: crmCustomRecords.createdAt, kind: "date" },
          updatedAt: { column: crmCustomRecords.updatedAt, kind: "date" },
          id: { column: crmCustomRecords.id, kind: "uuid" },
        },
        attributeDefs: defs,
      };
      const filterSql = buildFilterCondition(fsCtx, input.filter);
      const orderBy = buildSortOrder(fsCtx, input.sort, [
        desc(crmCustomRecords.updatedAt),
        asc(crmCustomRecords.id),
      ]);
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      const queryPat = input.query ? literal(input.query) : null;
      const rows = await ctx.tx
        .select()
        .from(crmCustomRecords)
        .where(
          and(
            eq(crmCustomRecords.organizationId, ctx.organizationId),
            eq(crmCustomRecords.objectId, obj.id),
            queryPat ? ilike(crmCustomRecords.title, queryPat) : undefined,
            filterSql,
          ),
        )
        .orderBy(...orderBy)
        .limit(limit + 1)
        .offset(offset);

      return CrmCustomRecordPage.parse({
        rows: rows.slice(0, limit).map((r) => ({
          id: r.id,
          objectId: r.objectId,
          objectSlug: obj.slug,
          title: r.title,
          attributes: r.attributes,
          version: r.version,
          createdAt: iso(r.createdAt),
          updatedAt: iso(r.updatedAt),
        })),
        nextOffset: rows.length > limit ? offset + limit : null,
      });
    },
  });

  actions.register("crm", {
    name: "crm.record.bulkUpdate",
    description:
      "Patch customAttributes across up to 100 CRM records of the same targetKind.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: CrmRecordBulkUpdate,
    output: CrmRecordBulkUpdateResult,
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "agent")
        throw new ActionError("FORBIDDEN", "Managed agents cannot bulk-update CRM records");
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      requireTargetPermission(ctx, input.targetKind, true);
    },
    handler: async (input, ctx) => {
      const ids = [...new Set(input.ids)];
      let updatedCount = 0;

      if (input.targetKind === "company") {
        const rows = await ctx.tx
          .select({ id: companies.id, version: companies.version })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              inArray(companies.id, ids),
            ),
          )
          .for("update");
        const profiles = await ctx.tx
          .select()
          .from(companyProfiles)
          .where(
            and(
              eq(companyProfiles.organizationId, ctx.organizationId),
              inArray(companyProfiles.companyId, ids),
            ),
          );
        const profileMap = new Map(profiles.map((p) => [p.companyId, p]));
        for (const row of rows) {
          const existing = profileMap.get(row.id);
          const { merged, allDefs } = await validateAndMergeCustomAttributes(
            ctx.tx,
            ctx.organizationId,
            "object",
            SYSTEM_OBJECT_IDS.company,
            existing?.attributes ?? {},
            input.customAttributes,
          );
          await ctx.tx
            .insert(companyProfiles)
            .values({
              organizationId: ctx.organizationId,
              companyId: row.id,
              attributes: merged,
            })
            .onConflictDoUpdate({
              target: [companyProfiles.organizationId, companyProfiles.companyId],
              set: { attributes: merged },
            });
          await ctx.tx
            .update(companies)
            .set({ version: sql`${companies.version} + 1` })
            .where(
              and(
                eq(companies.organizationId, ctx.organizationId),
                eq(companies.id, row.id),
              ),
            );
          await syncAttributeValues(
            ctx.tx,
            ctx.organizationId,
            "company",
            row.id,
            allDefs,
            merged,
          );
          await publishChanged(bus, ctx, "company", {
            id: row.id,
            version: row.version + 1,
          });
          touchRecord(ctx, { module: "crm", type: "company", id: row.id });
          updatedCount++;
        }
      } else if (input.targetKind === "contact") {
        const rows = await ctx.tx
          .select({ id: contacts.id, version: contacts.version })
          .from(contacts)
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              inArray(contacts.id, ids),
            ),
          )
          .for("update");
        const profiles = await ctx.tx
          .select()
          .from(contactProfiles)
          .where(
            and(
              eq(contactProfiles.organizationId, ctx.organizationId),
              inArray(contactProfiles.contactId, ids),
            ),
          );
        const profileMap = new Map(profiles.map((p) => [p.contactId, p]));
        for (const row of rows) {
          const existing = profileMap.get(row.id);
          const { merged, allDefs } = await validateAndMergeCustomAttributes(
            ctx.tx,
            ctx.organizationId,
            "object",
            SYSTEM_OBJECT_IDS.contact,
            existing?.attributes ?? {},
            input.customAttributes,
          );
          await ctx.tx
            .insert(contactProfiles)
            .values({
              organizationId: ctx.organizationId,
              contactId: row.id,
              attributes: merged,
            })
            .onConflictDoUpdate({
              target: [contactProfiles.organizationId, contactProfiles.contactId],
              set: { attributes: merged },
            });
          await ctx.tx
            .update(contacts)
            .set({ version: sql`${contacts.version} + 1` })
            .where(
              and(
                eq(contacts.organizationId, ctx.organizationId),
                eq(contacts.id, row.id),
              ),
            );
          await syncAttributeValues(
            ctx.tx,
            ctx.organizationId,
            "contact",
            row.id,
            allDefs,
            merged,
          );
          await publishChanged(bus, ctx, "contact", {
            id: row.id,
            version: row.version + 1,
          });
          touchRecord(ctx, { module: "crm", type: "contact", id: row.id });
          updatedCount++;
        }
      } else if (input.targetKind === "deal") {
        const rows = await ctx.tx
          .select()
          .from(deals)
          .where(
            and(
              eq(deals.organizationId, ctx.organizationId),
              inArray(deals.id, ids),
            ),
          )
          .for("update");
        for (const row of rows) {
          const { merged, allDefs } = await validateAndMergeCustomAttributes(
            ctx.tx,
            ctx.organizationId,
            "object",
            SYSTEM_OBJECT_IDS.deal,
            row.customAttributes ?? {},
            input.customAttributes,
          );
          await ctx.tx
            .update(deals)
            .set({
              customAttributes: merged,
              version: sql`${deals.version} + 1`,
            })
            .where(
              and(
                eq(deals.organizationId, ctx.organizationId),
                eq(deals.id, row.id),
              ),
            );
          await syncAttributeValues(
            ctx.tx,
            ctx.organizationId,
            "deal",
            row.id,
            allDefs,
            merged,
          );
          await publishChanged(bus, ctx, "deal", {
            id: row.id,
            version: row.version + 1,
          });
          touchRecord(ctx, { module: "crm", type: "deal", id: row.id });
          updatedCount++;
        }
      } else {
        const rows = await ctx.tx
          .select()
          .from(crmCustomRecords)
          .where(
            and(
              eq(crmCustomRecords.organizationId, ctx.organizationId),
              inArray(crmCustomRecords.id, ids),
            ),
          )
          .for("update");
        const now = new Date();
        for (const row of rows) {
          const { merged, allDefs } = await validateAndMergeCustomAttributes(
            ctx.tx,
            ctx.organizationId,
            "object",
            row.objectId,
            row.attributes ?? {},
            input.customAttributes,
          );
          await ctx.tx
            .update(crmCustomRecords)
            .set({
              attributes: merged,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(crmCustomRecords.organizationId, ctx.organizationId),
                eq(crmCustomRecords.id, row.id),
              ),
            );
          await syncAttributeValues(
            ctx.tx,
            ctx.organizationId,
            "custom_record",
            row.id,
            allDefs,
            merged,
          );
          await publishChanged(bus, ctx, "record", {
            id: row.id,
            version: row.version + 1,
          });
          touchRecord(ctx, { module: "crm", type: "custom-record", id: row.id });
          updatedCount++;
        }
      }

      return { updatedCount };
    },
  });
}
