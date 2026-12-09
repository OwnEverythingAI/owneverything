import { z } from "zod";
import {
  CompanyRecord,
  ContactRecord,
  DealRecord,
  CompanySearchPage,
  ContactSearchPage,
  DealSearchPage,
  CrmAttributeDefinition,
  CrmCustomRecord,
  CrmCustomRecordPage,
  CrmFilterGroup,
  CrmList,
  CrmListEntry,
  CrmListView,
  CrmObject,
  CrmSchemaSnapshot,
  CrmSortSpec,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { FilterField } from "@owneverything/ui";
import { parseUsdAmount } from "./usd.ts";

export type Entity = "company" | "contact" | "deal";
export type BuiltinOrCustomEntity = Entity | "custom_record";
export type Company = z.infer<typeof CompanyRecord>;
export type Contact = z.infer<typeof ContactRecord>;
export type Deal = z.infer<typeof DealRecord>;
export type CustomRecord = z.infer<typeof CrmCustomRecord>;
export type CrmAttributeDef = z.infer<typeof CrmAttributeDefinition>;
export type CrmObjectItem = z.infer<typeof CrmObject>;
export type CrmListItem = z.infer<typeof CrmList>;
export type CrmListEntryItem = z.infer<typeof CrmListEntry>;
export type CrmListViewItem = z.infer<typeof CrmListView>;
export type CrmSchema = z.infer<typeof CrmSchemaSnapshot>;
export type CrmRecord = Company | Contact | Deal;
export type CrmRow = CrmRecord & {
  companyName?: string | null;
  contactName?: string | null;
  ownerName?: string | null;
};

export const SYSTEM_OBJECT_IDS: Record<Entity, string> = {
  company: "00000000-0000-4000-8000-000000000001",
  contact: "00000000-0000-4000-8000-000000000002",
  deal: "00000000-0000-4000-8000-000000000003",
};

export const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
export const titles = {
  company: "Companies",
  contact: "Contacts",
  deal: "Deals",
};
export const emptyHints = {
  company: "Companies group the contacts, deals and conversations for one customer.",
  contact: "Contacts are the people you work with at each company.",
  deal: "Deals track an opportunity through your pipeline, from first conversation to close.",
};
export const readPermission = {
  company: "customer:read",
  contact: "person:read",
  deal: "deal:read",
};
export const writePermission = {
  company: "customer:write",
  contact: "person:write",
  deal: "deal:write",
};
export const schemas = {
  company: CompanyRecord,
  contact: ContactRecord,
  deal: DealRecord,
};
export const searchSchemas = {
  company: CompanySearchPage,
  contact: ContactSearchPage,
  deal: DealSearchPage,
  custom_record: CrmCustomRecordPage,
};
export const stages = [
  "discovery",
  "qualified",
  "proposal",
  "negotiation",
  "won",
  "lost",
] as const;
export const recordName = (record: CrmRecord) =>
  "displayName" in record ? record.displayName : record.name;
/** A stored key such as `in_progress` as a label: `In progress`. */
export const sentenceCase = (key: string) =>
  key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ");
/** `1 record`, `3 records`. */
export const recordCount = (count: number) => `${count} ${count === 1 ? "record" : "records"}`;
const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
/** `address (label)` per line. */
export function parseLabeled(value: string, key: "address" | "number") {
  return lines(value).map((line) => {
    const match = /^(.*?)\s*\(([^)]*)\)$/.exec(line);
    return { [key]: (match ? match[1]! : line).trim(), label: (match ? match[2]! : "").trim() };
  });
}
export const formatLabeled = (rows: { label: string }[], key: "address" | "number") =>
  rows
    .map((row) => `${(row as Record<string, string>)[key]}${row.label ? ` (${row.label})` : ""}`)
    .join("\n");
const legacyStages = ["discovery", "qualified", "proposal", "negotiation", "won", "lost"];
export function formInput(
  entity: Entity,
  form: HTMLFormElement,
  selected: CrmRecord | null,
) {
  const data = new FormData(form);
  const text = (name: string) => String(data.get(name) ?? "").trim();
  const has = (name: string) => data.has(name);
  const customAttrsPatch = has("__customAttributes")
    ? (JSON.parse(text("__customAttributes") || "{}") as Record<string, unknown>)
    : undefined;
  const common = {
    attributes: selected?.attributes ?? {},
    ...(customAttrsPatch !== undefined ? { customAttributes: customAttrsPatch } : {}),
    ...(selected ? { id: selected.id, expectedVersion: selected.version } : {}),
  };
  if (entity === "company")
    return {
      ...common,
      name: text("name"),
      ...(has("domain")
        ? {
            domain:
              text("domain")
                .toLowerCase()
                .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
                .replace(/[/?#].*$/, "")
                .replace(/^www\./, "") || null,
            industry: text("industry") || null,
            sizeBand: text("sizeBand") || null,
            ...(has("description") ? { description: text("description") || null } : {}),
            address:
              text("line1") || text("city") || text("region") || text("postalCode") || text("country")
                ? {
                    line1: text("line1"),
                    line2: text("line2"),
                    city: text("city"),
                    region: text("region"),
                    postalCode: text("postalCode"),
                    country: text("country"),
                  }
                : null,
          }
        : {}),
    };
  if (entity === "contact")
    return {
      ...common,
      displayName: text("name"),
      email: text("email") || null,
      companyId: text("companyId") || null,
      ...(has("title")
        ? {
            title: text("title") || null,
            additionalEmails: parseLabeled(text("additionalEmails"), "address"),
            phones: parseLabeled(text("phones"), "number"),
          }
        : {}),
    };
  if (selected && "currency" in selected && selected.currency !== "USD")
    throw new Error("This editor supports USD deals only");
  const stageKey = text("stageKey") || "discovery";
  const probability = text("probability");
  return {
    ...common,
    name: text("name"),
    companyId: text("companyId"),
    contactId: text("contactId") || null,
    stageKey,
    stage: legacyStages.includes(stageKey) ? stageKey : "discovery",
    valueMinor: parseUsdAmount(text("amount")),
    currency: "USD",
    ...(has("ownerId")
      ? {
          ownerId: text("ownerId") || null,
          expectedCloseDate: text("expectedCloseDate") || null,
          probability: probability === "" ? null : Number(probability),
          source: text("source") || null,
          lostReason: text("lostReason") || null,
          contactRoles: JSON.parse(text("contactRoles") || "[]"),
        }
      : {}),
  };
}
export const CrmView = z.object({
  entity: z.enum(["company", "contact", "deal", "custom_record", "list"]).default("deal"),
  objectSlug: z.string().max(48).optional(),
  listId: z.uuid().optional(),
  layout: z.enum(["list", "board", "forecast", "pipeline"]).default("list"),
  query: z.string().max(200).default(""),
  /** Older links used the original stage names. */
  stage: z.enum(stages).optional(),
  stageKey: z.string().max(40).optional(),
  ownership: z.enum(["any", "mine", "unassigned"]).optional(),
  ownerId: z.string().max(200).optional(),
  companyId: z.uuid().optional(),
  closeFrom: z.iso.date().optional(),
  closeThrough: z.iso.date().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  minValueMinor: z.number().int().min(0).optional(),
  maxValueMinor: z.number().int().min(0).optional(),
  viewId: z.uuid().optional(),
  filter: CrmFilterGroup.optional(),
  sort: CrmSortSpec.optional(),
});
export type CrmViewState = z.infer<typeof CrmView>;

export function attributeToFilterField(
  def: CrmAttributeDef,
  members: readonly { id: string; name: string }[] = [],
  prefix = "attr:",
): FilterField {
  const key = `${prefix}${def.key}`;
  switch (def.type) {
    case "number":
    case "currency":
      return { key, label: def.label, type: "number" };
    case "date":
      return { key, label: def.label, type: "date" };
    case "checkbox":
      return { key, label: def.label, type: "boolean" };
    case "select":
    case "multi_select":
      return {
        key,
        label: def.label,
        type: "select",
        options: (def.config.options ?? []).map((opt) => ({
          value: opt.id,
          label: opt.label,
        })),
      };
    case "member":
      return {
        key,
        label: def.label,
        type: "select",
        options: members.map((m) => ({ value: m.id, label: m.name })),
      };
    default:
      return { key, label: def.label, type: "text" };
  }
}

export function formatCustomAttributeValue(
  def: CrmAttributeDef,
  value: unknown,
  members: readonly { id: string; name: string }[] = [],
  refTitles?: ReadonlyMap<string, string>,
): string {
  if (value === null || value === undefined || value === "") return "—";
  switch (def.type) {
    case "currency": {
      const n = Number(value);
      if (!Number.isFinite(n)) return String(value);
      const code = def.config.currencyCode ?? "USD";
      try {
        return new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: code,
          maximumFractionDigits: 2,
        }).format(n);
      } catch {
        return `${code} ${n}`;
      }
    }
    case "number": {
      const n = Number(value);
      return Number.isFinite(n) ? n.toLocaleString("en-US") : String(value);
    }
    case "checkbox":
      return value ? "Yes" : "No";
    case "date":
      return formatDay(String(value));
    case "select": {
      const opt = def.config.options?.find((o) => o.id === String(value));
      return opt?.label ?? String(value);
    }
    case "multi_select": {
      if (!Array.isArray(value) || !value.length) return "—";
      return value
        .map(
          (id) =>
            def.config.options?.find((o) => o.id === String(id))?.label ??
            String(id),
        )
        .join(", ");
    }
    case "member":
      return (
        members.find((m) => m.id === String(value))?.name ?? String(value)
      );
    case "record_ref":
      return refTitles?.get(String(value)) ?? String(value).slice(0, 8);
    default:
      return String(value);
  }
}
/** Server filters for deals from the URL view state. */
export function dealFilters(view: Partial<CrmViewState>) {
  return Object.fromEntries(
    Object.entries({
      query: view.query,
      stageKey: view.stageKey ?? view.stage,
      ownership: view.ownership,
      ownerId: view.ownerId,
      companyId: view.companyId,
      closeFrom: view.closeFrom,
      closeThrough: view.closeThrough,
      currency: view.currency,
      minValueMinor: view.minValueMinor,
      maxValueMinor: view.maxValueMinor,
    }).filter(([, value]) => value !== undefined && value !== ""),
  );
}
