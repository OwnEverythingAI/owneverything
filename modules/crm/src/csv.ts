import { randomUUID } from "node:crypto";
import {
  and,
  arrayOverlaps,
  asc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type AnyColumn,
} from "drizzle-orm";
import { z } from "zod";
import {
  CompanyDomain,
  CompanySizeBand,
  CrmExportCsvInput,
  CrmExportCsvResult,
  CrmImportCsvInput,
  CrmImportCsvResult,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  requireWorkspaceMember,
  type ActionContext,
  type DbExecutor,
  type ServerPlugin,
} from "@owneverything/core";
import {
  companyProfiles,
  contactCompanyHistory,
  contactProfiles,
  crmCustomRecords,
  crmListEntries,
  crmLists,
  crmObjects,
  deals,
} from "./schema.ts";
import {
  buildFilterCondition,
  buildSortOrder,
  ensureSystemObject,
  loadAttributeDefinitions,
  syncAttributeValues,
  validateAndMergeCustomAttributes,
  type CrmAttributeRow,
  type FilterSortContext,
} from "./custom-attributes.ts";
import {
  companyColumns,
  companyProfileJoin,
  contactColumns,
  contactProfileJoin,
  dealColumns,
  domainKey,
  emailKey,
  familyOf,
  SYSTEM_OBJECT_IDS,
  toCompany,
  toContact,
} from "./records.ts";
import {
  lockPipeline,
  publishChanged,
  requireCrmReader,
  requireTargetPermission,
} from "./shared.ts";
import { currentPipeline } from "./pipeline.ts";

const MAX_CSV_ROWS = 1000;
const FORMULA_PREFIX_RE = /^[\s]*[=+\-@\t\r\n]/;

/**
 * Parses RFC-4180 CSV text (with optional UTF-8 BOM, quoted cells, escaped `""`,
 * and embedded newlines inside quotes) into rows of string cells.
 */
export function parseRfc4180Csv(rawCsv: string): string[][] {
  const input = rawCsv.startsWith("\uFEFF") ? rawCsv.slice(1) : rawCsv;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    throw new ActionError("INVALID_INPUT", "Malformed CSV: unterminated quoted field");
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

/**
 * Neutralizes spreadsheet formula injection (OWASP CSV injection) by prefixing
 * leading `=`, `+`, `-`, `@`, `\t`, `\r`, `\n` (including after whitespace) with `'`.
 */
export function escapeCsvFormula(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = Array.isArray(value)
    ? value.join("; ")
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  return FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
}

export function serializeCsvCell(value: unknown): string {
  const safe = escapeCsvFormula(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function serializeRfc4180Csv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines = [headers.map(serializeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(serializeCsvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

function parseMappedTargetField(target: string): {
  kind: "builtin" | "custom";
  key: string;
} {
  if (target.startsWith("customAttributes.")) {
    return { kind: "custom", key: target.slice("customAttributes.".length) };
  }
  if (target.startsWith("attr:")) {
    return { kind: "custom", key: target.slice("attr:".length) };
  }
  return { kind: "builtin", key: target };
}

function coerceCsvCustomValue(def: CrmAttributeRow, raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  switch (def.type) {
    case "number":
    case "currency":
      return Number(trimmed);
    case "checkbox":
      if (trimmed.toLowerCase() === "true" || trimmed === "1" || trimmed.toLowerCase() === "yes")
        return true;
      if (trimmed.toLowerCase() === "false" || trimmed === "0" || trimmed.toLowerCase() === "no")
        return false;
      throw new ActionError("INVALID_INPUT", `${def.label} must be true or false`);
    case "multi_select":
      return trimmed
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean);
    default:
      return trimmed;
  }
}

export function installCsv({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("crm", {
    name: "crm.import.csv",
    description:
      "Import up to 1000 rows from an RFC-4180 CSV into companies, contacts, deals, or a custom object with deduplication.",
    permission: "customer:write",
    mutation: true,
    riskTier: "internal_write",
    governanceCategories: ["destructive"],
    agentInvocable: false,
    input: CrmImportCsvInput,
    output: CrmImportCsvResult,
    authorize: async (input, ctx) => {
      if (ctx.actor.kind === "agent")
        throw new ActionError("FORBIDDEN", "Managed agents cannot import CRM CSV files");
      if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
      requireTargetPermission(ctx, input.targetKind, true);
    },
    handler: async (input, ctx) => {
      const table = parseRfc4180Csv(input.csv);
      if (table.length < 2) {
        throw new ActionError(
          "INVALID_INPUT",
          "CSV must include a header row and at least one data row",
        );
      }
      const headers = table[0]!;
      const dataRows = table.slice(1);
      if (dataRows.length > MAX_CSV_ROWS) {
        throw new ActionError(
          "INVALID_INPUT",
          `CSV import is limited to ${MAX_CSV_ROWS} rows per batch`,
        );
      }

      const duplicatePolicy = input.duplicatePolicy ?? "skip";
      let objectId: string;
      if (input.targetKind === "custom_record") {
        if (!input.objectId) {
          throw new ActionError(
            "INVALID_INPUT",
            "objectId is required when importing custom_record rows",
          );
        }
        const [obj] = await ctx.tx
          .select({ id: crmObjects.id })
          .from(crmObjects)
          .where(
            and(
              eq(crmObjects.organizationId, ctx.organizationId),
              eq(crmObjects.id, input.objectId),
            ),
          );
        if (!obj) throw new ActionError("NOT_FOUND", "Custom object is unavailable");
        objectId = obj.id;
      } else {
        objectId = SYSTEM_OBJECT_IDS[input.targetKind];
        await ensureSystemObject(ctx.tx, ctx.organizationId, objectId);
      }

      const defs = await loadAttributeDefinitions(
        ctx.tx,
        ctx.organizationId,
        "object",
        objectId,
        false,
      );
      const defsByKey = new Map(defs.map((d) => [d.key, d]));

      const builtinSet = new Set(
        input.targetKind === "company"
          ? ["name", "domain", "industry", "sizeBand", "description"]
          : input.targetKind === "contact"
            ? ["displayName", "name", "email", "title", "companyDomain", "companyId"]
            : input.targetKind === "deal"
              ? [
                  "name",
                  "companyId",
                  "companyDomain",
                  "valueMinor",
                  "amount",
                  "currency",
                  "stageKey",
                  "stage",
                  "source",
                  "expectedCloseDate",
                ]
              : ["title", "name"],
      );

      let created = 0;
      let updated = 0;
      let skipped = 0;
      const errors: Array<{ row: number; message: string }> = [];
      const seenDomains = new Set<string>();
      const seenEmails = new Set<string>();

      for (let idx = 0; idx < dataRows.length; idx++) {
        const rowNum = idx + 1;
        const rawRow = dataRows[idx]!;
        const builtins: Record<string, string> = {};
        const customPatch: Record<string, unknown> = {};

        for (let colIdx = 0; colIdx < headers.length; colIdx++) {
          const headerName = headers[colIdx]!;
          const targetField = input.mapping[headerName];
          if (!targetField) continue;
          const rawValue = rawRow[colIdx] ?? "";
          const parsedTarget = parseMappedTargetField(targetField);

          if (
            parsedTarget.kind === "builtin" &&
            builtinSet.has(parsedTarget.key)
          ) {
            builtins[parsedTarget.key] = rawValue.trim();
          } else {
            const def = defsByKey.get(parsedTarget.key);
            if (!def) {
              if (errors.length < 100) {
                errors.push({
                  row: rowNum,
                  message: `Unknown target field: ${targetField}`,
                });
              }
              skipped++;
              builtins["__invalid__"] = "1";
              break;
            }
            try {
              const coerced = coerceCsvCustomValue(def, rawValue);
              if (coerced !== null) customPatch[def.key] = coerced;
            } catch (err) {
              if (errors.length < 100) {
                errors.push({
                  row: rowNum,
                  message: err instanceof Error ? err.message : "Invalid value",
                });
              }
              skipped++;
              builtins["__invalid__"] = "1";
              break;
            }
          }
        }
        if (builtins["__invalid__"] === "1") continue;

        let committedDomainKey: string | null = null;
        let committedEmailKey: string | null = null;

        try {
          await ctx.tx.transaction(async (sp) => {
            if (input.targetKind === "company") {
              const name = builtins["name"] ?? "";
              if (!name) throw new ActionError("INVALID_INPUT", "Company name is required");
              const rawDomain = builtins["domain"] || "";
              const dKey = rawDomain ? domainKey(rawDomain) : "";
              if (dKey) CompanyDomain.parse(dKey);
              const sizeBand = builtins["sizeBand"]
                ? CompanySizeBand.parse(builtins["sizeBand"])
                : undefined;

              let existingId: string | null = null;
              if (dKey && duplicatePolicy !== "create") {
                if (seenDomains.has(dKey) && duplicatePolicy === "skip") {
                  skipped++;
                  return;
                }
                const [existing] = await sp
                  .select({ companyId: companyProfiles.companyId })
                  .from(companyProfiles)
                  .where(
                    and(
                      eq(companyProfiles.organizationId, ctx.organizationId),
                      eq(companyProfiles.domainKey, dKey),
                    ),
                  )
                  .limit(1);
                if (existing) existingId = existing.companyId;
              }

              if (existingId && duplicatePolicy === "skip") {
                if (dKey) committedDomainKey = dKey;
                skipped++;
                return;
              }

              if (existingId && duplicatePolicy === "update") {
                const [profile] = await sp
                  .select()
                  .from(companyProfiles)
                  .where(
                    and(
                      eq(companyProfiles.organizationId, ctx.organizationId),
                      eq(companyProfiles.companyId, existingId),
                    ),
                  );
                const { merged, allDefs } = await validateAndMergeCustomAttributes(
                  sp,
                  ctx.organizationId,
                  "object",
                  SYSTEM_OBJECT_IDS.company,
                  profile?.attributes ?? {},
                  customPatch,
                );
                const [comp] = await sp
                  .update(companies)
                  .set({ name, version: sql`${companies.version} + 1` })
                  .where(
                    and(
                      eq(companies.organizationId, ctx.organizationId),
                      eq(companies.id, existingId),
                    ),
                  )
                  .returning({ version: companies.version });
                await sp
                  .update(companyProfiles)
                  .set({
                    ...(builtins["industry"] !== undefined
                      ? { industry: builtins["industry"] || null }
                      : {}),
                    ...(sizeBand !== undefined ? { sizeBand } : {}),
                    ...(builtins["description"] !== undefined
                      ? { description: builtins["description"] || null }
                      : {}),
                    attributes: merged,
                  })
                  .where(
                    and(
                      eq(companyProfiles.organizationId, ctx.organizationId),
                      eq(companyProfiles.companyId, existingId),
                    ),
                  );
                await syncAttributeValues(
                  sp,
                  ctx.organizationId,
                  "company",
                  existingId,
                  allDefs,
                  merged,
                );
                await publishChanged(bus, { ...ctx, tx: sp }, "company", {
                  id: existingId,
                  version: comp!.version,
                });
                if (dKey) committedDomainKey = dKey;
                updated++;
                return;
              }

              const { merged, allDefs } = await validateAndMergeCustomAttributes(
                sp,
                ctx.organizationId,
                "object",
                SYSTEM_OBJECT_IDS.company,
                {},
                customPatch,
                { enforceRequired: true },
              );
              const id = randomUUID();
              await sp.insert(companies).values({
                organizationId: ctx.organizationId,
                id,
                name,
                attributes: {},
              });
              await sp.insert(companyProfiles).values({
                organizationId: ctx.organizationId,
                companyId: id,
                domain: dKey || null,
                domainKey: dKey || null,
                industry: builtins["industry"] || null,
                sizeBand: sizeBand ?? null,
                description: builtins["description"] || null,
                attributes: merged,
              });
              await syncAttributeValues(
                sp,
                ctx.organizationId,
                "company",
                id,
                allDefs,
                merged,
              );
              await publishChanged(bus, { ...ctx, tx: sp }, "company", {
                id,
                version: 1,
              });
              if (dKey) committedDomainKey = dKey;
              created++;
            } else if (input.targetKind === "contact") {
              const displayName = builtins["displayName"] || builtins["name"] || "";
              if (!displayName)
                throw new ActionError("INVALID_INPUT", "Contact displayName is required");
              const rawEmail = builtins["email"] || "";
              const normEmail = rawEmail
                ? z.email().max(320).parse(rawEmail).toLowerCase()
                : null;
              let resolvedCompanyId: string | null = builtins["companyId"] || null;
              if (!resolvedCompanyId && builtins["companyDomain"]) {
                const cDomain = domainKey(builtins["companyDomain"]);
                const [comp] = await sp
                  .select({ companyId: companyProfiles.companyId })
                  .from(companyProfiles)
                  .where(
                    and(
                      eq(companyProfiles.organizationId, ctx.organizationId),
                      eq(companyProfiles.domainKey, cDomain),
                    ),
                  )
                  .limit(1);
                if (comp) resolvedCompanyId = comp.companyId;
              }

              let existingId: string | null = null;
              const eKey = normEmail ? emailKey(normEmail) : null;
              if (eKey && duplicatePolicy !== "create") {
                if (seenEmails.has(eKey) && duplicatePolicy === "skip") {
                  skipped++;
                  return;
                }
                const [existing] = await sp
                  .select({ id: contacts.id })
                  .from(contacts)
                  .leftJoin(
                    contactProfiles,
                    and(
                      eq(contactProfiles.organizationId, contacts.organizationId),
                      eq(contactProfiles.contactId, contacts.id),
                    ),
                  )
                  .where(
                    and(
                      eq(contacts.organizationId, ctx.organizationId),
                      isNull(contactProfiles.mergedIntoId),
                      or(
                        eq(sql`lower(${contacts.email})`, eKey),
                        arrayOverlaps(contactProfiles.emailKeys, [eKey]),
                      ),
                    ),
                  )
                  .limit(1);
                if (existing) existingId = existing.id;
              }

              if (existingId && duplicatePolicy === "skip") {
                if (eKey) committedEmailKey = eKey;
                skipped++;
                return;
              }

              if (existingId && duplicatePolicy === "update") {
                const [profile] = await sp
                  .select()
                  .from(contactProfiles)
                  .where(
                    and(
                      eq(contactProfiles.organizationId, ctx.organizationId),
                      eq(contactProfiles.contactId, existingId),
                    ),
                  );
                const { merged, allDefs } = await validateAndMergeCustomAttributes(
                  sp,
                  ctx.organizationId,
                  "object",
                  SYSTEM_OBJECT_IDS.contact,
                  profile?.attributes ?? {},
                  customPatch,
                );
                const [ct] = await sp
                  .update(contacts)
                  .set({
                    displayName,
                    ...(resolvedCompanyId ? { companyId: resolvedCompanyId } : {}),
                    version: sql`${contacts.version} + 1`,
                  })
                  .where(
                    and(
                      eq(contacts.organizationId, ctx.organizationId),
                      eq(contacts.id, existingId),
                    ),
                  )
                  .returning({ version: contacts.version });
                await sp
                  .insert(contactProfiles)
                  .values({
                    organizationId: ctx.organizationId,
                    contactId: existingId,
                    title: builtins["title"] || null,
                    emailKeys: normEmail ? [emailKey(normEmail)] : [],
                    attributes: merged,
                  })
                  .onConflictDoUpdate({
                    target: [
                      contactProfiles.organizationId,
                      contactProfiles.contactId,
                    ],
                    set: {
                      ...(builtins["title"] !== undefined
                        ? { title: builtins["title"] || null }
                        : {}),
                      attributes: merged,
                    },
                  });
                await syncAttributeValues(
                  sp,
                  ctx.organizationId,
                  "contact",
                  existingId,
                  allDefs,
                  merged,
                );
                await publishChanged(bus, { ...ctx, tx: sp }, "contact", {
                  id: existingId,
                  version: ct!.version,
                });
                if (eKey) committedEmailKey = eKey;
                updated++;
                return;
              }

              const { merged, allDefs } = await validateAndMergeCustomAttributes(
                sp,
                ctx.organizationId,
                "object",
                SYSTEM_OBJECT_IDS.contact,
                {},
                customPatch,
                { enforceRequired: true },
              );
              const id = randomUUID();
              await sp.insert(contacts).values({
                organizationId: ctx.organizationId,
                id,
                displayName,
                email: normEmail,
                companyId: resolvedCompanyId,
                attributes: {},
              });
              await sp.insert(contactProfiles).values({
                organizationId: ctx.organizationId,
                contactId: id,
                title: builtins["title"] || null,
                emailKeys: normEmail ? [emailKey(normEmail)] : [],
                attributes: merged,
              });
              if (resolvedCompanyId) {
                await sp.insert(contactCompanyHistory).values({
                  organizationId: ctx.organizationId,
                  id: randomUUID(),
                  contactId: id,
                  fromCompanyId: null,
                  toCompanyId: resolvedCompanyId,
                  actor: ctx.actor,
                  changedAt: new Date(),
                });
              }
              await syncAttributeValues(
                sp,
                ctx.organizationId,
                "contact",
                id,
                allDefs,
                merged,
              );
              await publishChanged(bus, { ...ctx, tx: sp }, "contact", {
                id,
                version: 1,
              });
              if (eKey) committedEmailKey = eKey;
              created++;
            } else if (input.targetKind === "deal") {
              const name = builtins["name"] ?? "";
              if (!name) throw new ActionError("INVALID_INPUT", "Deal name is required");
              let companyId = builtins["companyId"] || "";
              if (!companyId && builtins["companyDomain"]) {
                const cDomain = domainKey(builtins["companyDomain"]);
                const [comp] = await sp
                  .select({ companyId: companyProfiles.companyId })
                  .from(companyProfiles)
                  .where(
                    and(
                      eq(companyProfiles.organizationId, ctx.organizationId),
                      eq(companyProfiles.domainKey, cDomain),
                    ),
                  )
                  .limit(1);
                if (comp) companyId = comp.companyId;
              }
              if (!companyId)
                throw new ActionError(
                  "INVALID_INPUT",
                  "Deal requires companyId or matching companyDomain",
                );
              const [compExists] = await sp
                .select({ id: companies.id })
                .from(companies)
                .where(
                  and(
                    eq(companies.organizationId, ctx.organizationId),
                    eq(companies.id, companyId),
                  ),
                );
              if (!compExists)
                throw new ActionError("INVALID_INPUT", "Deal company not found");

              const currency = (builtins["currency"] || "USD").toUpperCase();
              const valueMinor = builtins["valueMinor"]
                ? Number.parseInt(builtins["valueMinor"], 10)
                : builtins["amount"]
                  ? Math.round(Number(builtins["amount"]) * 100)
                  : 0;
              if (!Number.isSafeInteger(valueMinor) || valueMinor < 0)
                throw new ActionError("INVALID_INPUT", "Invalid deal valueMinor");

              await lockPipeline({ ...ctx, tx: sp });
              const { pipeline } = await currentPipeline(sp, ctx.organizationId);
              const stageKey = builtins["stageKey"] || builtins["stage"] || "discovery";
              if (!pipeline.stages.some((s) => s.key === stageKey))
                throw new ActionError("INVALID_INPUT", `Invalid deal stageKey: ${stageKey}`);
              const stage = familyOf(stageKey);

              let existingDeal: typeof deals.$inferSelect | undefined;
              if (duplicatePolicy !== "create") {
                [existingDeal] = await sp
                  .select()
                  .from(deals)
                  .where(
                    and(
                      eq(deals.organizationId, ctx.organizationId),
                      eq(deals.companyId, companyId),
                      sql`lower(${deals.name}) = ${name.toLowerCase()}`,
                    ),
                  )
                  .limit(1);
              }
              if (existingDeal && duplicatePolicy === "skip") {
                skipped++;
                return;
              }
              if (existingDeal && duplicatePolicy === "update") {
                const { merged, allDefs } = await validateAndMergeCustomAttributes(
                  sp,
                  ctx.organizationId,
                  "object",
                  SYSTEM_OBJECT_IDS.deal,
                  existingDeal.customAttributes ?? {},
                  customPatch,
                );
                const [d] = await sp
                  .update(deals)
                  .set({
                    valueMinor,
                    currency,
                    stageKey,
                    stage,
                    ...(builtins["source"] !== undefined
                      ? { source: builtins["source"] || null }
                      : {}),
                    ...(builtins["expectedCloseDate"] !== undefined
                      ? { expectedCloseDate: builtins["expectedCloseDate"] || null }
                      : {}),
                    customAttributes: merged,
                    version: existingDeal.version + 1,
                  })
                  .where(
                    and(
                      eq(deals.organizationId, ctx.organizationId),
                      eq(deals.id, existingDeal.id),
                    ),
                  )
                  .returning({ version: deals.version });
                await syncAttributeValues(
                  sp,
                  ctx.organizationId,
                  "deal",
                  existingDeal.id,
                  allDefs,
                  merged,
                );
                await publishChanged(bus, { ...ctx, tx: sp }, "deal", {
                  id: existingDeal.id,
                  version: d!.version,
                });
                updated++;
                return;
              }

              const { merged, allDefs } = await validateAndMergeCustomAttributes(
                sp,
                ctx.organizationId,
                "object",
                SYSTEM_OBJECT_IDS.deal,
                {},
                customPatch,
                { enforceRequired: true },
              );
              const id = randomUUID();
              await sp.insert(deals).values({
                organizationId: ctx.organizationId,
                id,
                name,
                companyId,
                contactId: null,
                valueMinor,
                currency,
                stage,
                stageKey,
                source: builtins["source"] || null,
                expectedCloseDate: builtins["expectedCloseDate"] || null,
                customAttributes: merged,
              });
              await syncAttributeValues(
                sp,
                ctx.organizationId,
                "deal",
                id,
                allDefs,
                merged,
              );
              await publishChanged(bus, { ...ctx, tx: sp }, "deal", {
                id,
                version: 1,
              });
              created++;
            } else {
              const title = builtins["title"] || builtins["name"] || "";
              if (!title)
                throw new ActionError("INVALID_INPUT", "Custom record title is required");
              let existingRec: typeof crmCustomRecords.$inferSelect | undefined;
              if (duplicatePolicy !== "create") {
                [existingRec] = await sp
                  .select()
                  .from(crmCustomRecords)
                  .where(
                    and(
                      eq(crmCustomRecords.organizationId, ctx.organizationId),
                      eq(crmCustomRecords.objectId, objectId),
                      sql`lower(${crmCustomRecords.title}) = ${title.toLowerCase()}`,
                    ),
                  )
                  .limit(1);
              }
              if (existingRec && duplicatePolicy === "skip") {
                skipped++;
                return;
              }
              const now = new Date();
              if (existingRec && duplicatePolicy === "update") {
                const { merged, allDefs } = await validateAndMergeCustomAttributes(
                  sp,
                  ctx.organizationId,
                  "object",
                  objectId,
                  existingRec.attributes ?? {},
                  customPatch,
                );
                await sp
                  .update(crmCustomRecords)
                  .set({
                    attributes: merged,
                    version: existingRec.version + 1,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(crmCustomRecords.organizationId, ctx.organizationId),
                      eq(crmCustomRecords.id, existingRec.id),
                    ),
                  );
                await syncAttributeValues(
                  sp,
                  ctx.organizationId,
                  "custom_record",
                  existingRec.id,
                  allDefs,
                  merged,
                );
                await publishChanged(bus, { ...ctx, tx: sp }, "record", {
                  id: existingRec.id,
                  version: existingRec.version + 1,
                });
                updated++;
                return;
              }

              const { merged, allDefs } = await validateAndMergeCustomAttributes(
                sp,
                ctx.organizationId,
                "object",
                objectId,
                {},
                customPatch,
                { enforceRequired: true },
              );
              const id = randomUUID();
              await sp.insert(crmCustomRecords).values({
                organizationId: ctx.organizationId,
                id,
                objectId,
                title,
                attributes: merged,
                version: 1,
                createdAt: now,
                updatedAt: now,
              });
              await syncAttributeValues(
                sp,
                ctx.organizationId,
                "custom_record",
                id,
                allDefs,
                merged,
              );
              await publishChanged(bus, { ...ctx, tx: sp }, "record", {
                id,
                version: 1,
              });
              created++;
            }
          });
          if (committedDomainKey) seenDomains.add(committedDomainKey);
          if (committedEmailKey) seenEmails.add(committedEmailKey);
        } catch (err) {
          if (errors.length < 100) {
            errors.push({
              row: rowNum,
              message: err instanceof Error ? err.message : "Failed to import row",
            });
          }
          skipped++;
        }
      }

      return CrmImportCsvResult.parse({ created, updated, skipped, errors });
    },
  });

  actions.register("crm", {
    name: "crm.export.csv",
    description:
      "Export up to 1000 CRM records or list entries as RFC-4180 CSV with formula-injection neutralization.",
    permission: "customer:read",
    mutation: false,
    riskTier: "read",
    governanceCategories: ["compliance"],
    agentInvocable: false,
    input: CrmExportCsvInput,
    output: CrmExportCsvResult,
    authorize: async (input, ctx) => {
      await requireCrmReader(input, ctx);
      requireTargetPermission(ctx, input.targetKind, false);
    },
    handler: async (input, ctx) => {
      let list: typeof crmLists.$inferSelect | null = null;
      let listDefs: CrmAttributeRow[] = [];
      if (input.listId) {
        const [foundList] = await ctx.tx
          .select()
          .from(crmLists)
          .where(
            and(
              eq(crmLists.organizationId, ctx.organizationId),
              eq(crmLists.id, input.listId),
            ),
          );
        if (!foundList) throw new ActionError("NOT_FOUND", "CRM list is unavailable");
        if (foundList.targetKind !== input.targetKind) {
          throw new ActionError(
            "INVALID_INPUT",
            `List targetKind is ${foundList.targetKind}, not ${input.targetKind}`,
          );
        }
        list = foundList;
        listDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "list",
          foundList.id,
          false,
        );
      }

      const resolvedObjectId = input.objectId ?? list?.targetObjectId ?? undefined;
      if (input.ids && input.ids.length === 0) {
        const cols = input.columns?.length ? input.columns : ["id"];
        return CrmExportCsvResult.parse({
          filename: `${input.targetKind}-export.csv`,
          rowCount: 0,
          csv: serializeRfc4180Csv(cols, []),
        });
      }

      const records: Array<Record<string, unknown>> = [];
      let defaultColumns: string[] = [];

      const listEntryJoin = (targetIdCol: AnyColumn) =>
        list
          ? and(
              eq(crmListEntries.organizationId, ctx.organizationId),
              eq(crmListEntries.listId, list.id),
              eq(crmListEntries.targetKind, input.targetKind),
              eq(crmListEntries.targetId, targetIdCol),
            )
          : undefined;

      if (input.targetKind === "company") {
        const objDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.company,
          false,
        );
        const defs = [...listDefs, ...objDefs];
        const fsCtx: FilterSortContext = {
          organizationId: ctx.organizationId,
          targetKind: "company",
          targetIdColumn: companies.id,
          builtinFields: {
            id: { column: companies.id, kind: "uuid" },
            name: { column: companies.name, kind: "text" },
            domain: { column: companyProfiles.domain, kind: "text" },
            industry: { column: companyProfiles.industry, kind: "text" },
            sizeBand: { column: companyProfiles.sizeBand, kind: "text" },
            description: { column: companyProfiles.description, kind: "text" },
            enrichedAt: { column: companyProfiles.enrichedAt, kind: "date" },
            ...(list
              ? {
                  stageOptionId: { column: crmListEntries.stageOptionId, kind: "text" },
                  position: { column: crmListEntries.position, kind: "number" },
                  targetTitle: { column: companies.name, kind: "text" },
                }
              : {}),
          },
          attributeDefs: defs,
          resolveAttrScope: (def) =>
            def.scopeKind === "list"
              ? { targetKind: "list_entry", targetIdColumn: crmListEntries.id }
              : { targetKind: "company", targetIdColumn: companies.id },
        };
        const filterSql = buildFilterCondition(fsCtx, input.filter);
        const orderBy = buildSortOrder(
          fsCtx,
          input.sort,
          list ? [asc(crmListEntries.position), asc(companies.id)] : [asc(companies.id)],
        );
        const baseSelect = ctx.tx
          .select({
            ...companyColumns,
            ...(list
              ? {
                  entryStageOptionId: crmListEntries.stageOptionId,
                  entryAttributes: crmListEntries.attributes,
                }
              : {}),
          })
          .from(companies)
          .leftJoin(companyProfiles, companyProfileJoin);
        const query = list
          ? baseSelect.innerJoin(crmListEntries, listEntryJoin(companies.id)!)
          : baseSelect;
        const rows = await query
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              input.ids ? inArray(companies.id, input.ids) : undefined,
              filterSql,
            ),
          )
          .orderBy(...orderBy)
          .limit(MAX_CSV_ROWS);
        for (const r of rows) {
          const c = toCompany(r);
          const entryAttrs =
            list && "entryAttributes" in r
              ? ((r as { entryAttributes?: Record<string, unknown> }).entryAttributes ?? {})
              : {};
          records.push({
            id: c.id,
            name: c.name,
            domain: c.domain ?? "",
            industry: c.industry ?? "",
            sizeBand: c.sizeBand ?? "",
            description: c.description ?? "",
            ...(c.customAttributes ?? {}),
            ...entryAttrs,
          });
        }
        defaultColumns = [
          "id",
          "name",
          "domain",
          "industry",
          "sizeBand",
          "description",
          ...objDefs.map((d) => d.key),
          ...listDefs.map((d) => d.key),
        ];
      } else if (input.targetKind === "contact") {
        const objDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.contact,
          false,
        );
        const defs = [...listDefs, ...objDefs];
        const fsCtx: FilterSortContext = {
          organizationId: ctx.organizationId,
          targetKind: "contact",
          targetIdColumn: contacts.id,
          builtinFields: {
            id: { column: contacts.id, kind: "uuid" },
            displayName: { column: contacts.displayName, kind: "text" },
            email: { column: contacts.email, kind: "text" },
            title: { column: contactProfiles.title, kind: "text" },
            enrichedAt: { column: contactProfiles.enrichedAt, kind: "date" },
            ...(list
              ? {
                  stageOptionId: { column: crmListEntries.stageOptionId, kind: "text" },
                  position: { column: crmListEntries.position, kind: "number" },
                  targetTitle: { column: contacts.displayName, kind: "text" },
                }
              : {}),
          },
          attributeDefs: defs,
          resolveAttrScope: (def) =>
            def.scopeKind === "list"
              ? { targetKind: "list_entry", targetIdColumn: crmListEntries.id }
              : { targetKind: "contact", targetIdColumn: contacts.id },
        };
        const filterSql = buildFilterCondition(fsCtx, input.filter);
        const orderBy = buildSortOrder(
          fsCtx,
          input.sort,
          list ? [asc(crmListEntries.position), asc(contacts.id)] : [asc(contacts.id)],
        );
        const baseSelect = ctx.tx
          .select({
            ...contactColumns,
            ...(list
              ? {
                  entryStageOptionId: crmListEntries.stageOptionId,
                  entryAttributes: crmListEntries.attributes,
                }
              : {}),
          })
          .from(contacts)
          .leftJoin(contactProfiles, contactProfileJoin);
        const query = list
          ? baseSelect.innerJoin(crmListEntries, listEntryJoin(contacts.id)!)
          : baseSelect;
        const rows = await query
          .where(
            and(
              eq(contacts.organizationId, ctx.organizationId),
              isNull(contactProfiles.mergedIntoId),
              input.ids ? inArray(contacts.id, input.ids) : undefined,
              filterSql,
            ),
          )
          .orderBy(...orderBy)
          .limit(MAX_CSV_ROWS);
        for (const r of rows) {
          const c = toContact(r);
          const entryAttrs =
            list && "entryAttributes" in r
              ? ((r as { entryAttributes?: Record<string, unknown> }).entryAttributes ?? {})
              : {};
          records.push({
            id: c.id,
            displayName: c.displayName,
            email: c.email ?? "",
            title: c.title ?? "",
            ...(c.customAttributes ?? {}),
            ...entryAttrs,
          });
        }
        defaultColumns = [
          "id",
          "displayName",
          "email",
          "title",
          ...objDefs.map((d) => d.key),
          ...listDefs.map((d) => d.key),
        ];
      } else if (input.targetKind === "deal") {
        const objDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          SYSTEM_OBJECT_IDS.deal,
          false,
        );
        const defs = [...listDefs, ...objDefs];
        const fsCtx: FilterSortContext = {
          organizationId: ctx.organizationId,
          targetKind: "deal",
          targetIdColumn: deals.id,
          builtinFields: {
            id: { column: deals.id, kind: "uuid" },
            name: { column: deals.name, kind: "text" },
            valueMinor: { column: deals.valueMinor, kind: "number" },
            currency: { column: deals.currency, kind: "text" },
            stageKey: { column: deals.stageKey, kind: "text" },
            stage: { column: deals.stage, kind: "text" },
            expectedCloseDate: { column: deals.expectedCloseDate, kind: "date" },
            source: { column: deals.source, kind: "text" },
            ...(list
              ? {
                  stageOptionId: { column: crmListEntries.stageOptionId, kind: "text" },
                  position: { column: crmListEntries.position, kind: "number" },
                  targetTitle: { column: deals.name, kind: "text" },
                }
              : {}),
          },
          attributeDefs: defs,
          resolveAttrScope: (def) =>
            def.scopeKind === "list"
              ? { targetKind: "list_entry", targetIdColumn: crmListEntries.id }
              : { targetKind: "deal", targetIdColumn: deals.id },
        };
        const filterSql = buildFilterCondition(fsCtx, input.filter);
        const orderBy = buildSortOrder(
          fsCtx,
          input.sort,
          list ? [asc(crmListEntries.position), asc(deals.id)] : [asc(deals.id)],
        );
        const baseSelect = ctx.tx
          .select({
            ...dealColumns,
            ...(list
              ? {
                  entryStageOptionId: crmListEntries.stageOptionId,
                  entryAttributes: crmListEntries.attributes,
                }
              : {}),
          })
          .from(deals);
        const query = list
          ? baseSelect.innerJoin(crmListEntries, listEntryJoin(deals.id)!)
          : baseSelect;
        const rows = await query
          .where(
            and(
              eq(deals.organizationId, ctx.organizationId),
              input.ids ? inArray(deals.id, input.ids) : undefined,
              filterSql,
            ),
          )
          .orderBy(...orderBy)
          .limit(MAX_CSV_ROWS);
        for (const d of rows) {
          const entryAttrs =
            list && "entryAttributes" in d
              ? ((d as { entryAttributes?: Record<string, unknown> }).entryAttributes ?? {})
              : {};
          records.push({
            id: d.id,
            name: d.name,
            valueMinor: d.valueMinor,
            currency: d.currency,
            stageKey: d.stageKey,
            expectedCloseDate: d.expectedCloseDate ?? "",
            source: d.source ?? "",
            ...(d.customAttributes ?? {}),
            ...entryAttrs,
          });
        }
        defaultColumns = [
          "id",
          "name",
          "valueMinor",
          "currency",
          "stageKey",
          "expectedCloseDate",
          "source",
          ...objDefs.map((d) => d.key),
          ...listDefs.map((d) => d.key),
        ];
      } else {
        if (!resolvedObjectId)
          throw new ActionError("INVALID_INPUT", "objectId is required for custom_record CSV export");
        const [obj] = await ctx.tx
          .select()
          .from(crmObjects)
          .where(
            and(
              eq(crmObjects.organizationId, ctx.organizationId),
              eq(crmObjects.id, resolvedObjectId),
            ),
          );
        if (!obj) throw new ActionError("NOT_FOUND", "Custom object is unavailable");
        const objDefs = await loadAttributeDefinitions(
          ctx.tx,
          ctx.organizationId,
          "object",
          obj.id,
          false,
        );
        const defs = [...listDefs, ...objDefs];
        const fsCtx: FilterSortContext = {
          organizationId: ctx.organizationId,
          targetKind: "custom_record",
          targetIdColumn: crmCustomRecords.id,
          builtinFields: {
            id: { column: crmCustomRecords.id, kind: "uuid" },
            title: { column: crmCustomRecords.title, kind: "text" },
            ...(list
              ? {
                  stageOptionId: { column: crmListEntries.stageOptionId, kind: "text" },
                  position: { column: crmListEntries.position, kind: "number" },
                  targetTitle: { column: crmCustomRecords.title, kind: "text" },
                }
              : {}),
          },
          attributeDefs: defs,
          resolveAttrScope: (def) =>
            def.scopeKind === "list"
              ? { targetKind: "list_entry", targetIdColumn: crmListEntries.id }
              : { targetKind: "custom_record", targetIdColumn: crmCustomRecords.id },
        };
        const filterSql = buildFilterCondition(fsCtx, input.filter);
        const orderBy = buildSortOrder(
          fsCtx,
          input.sort,
          list
            ? [asc(crmListEntries.position), asc(crmCustomRecords.id)]
            : [asc(crmCustomRecords.id)],
        );
        const baseSelect = ctx.tx
          .select({
            id: crmCustomRecords.id,
            title: crmCustomRecords.title,
            attributes: crmCustomRecords.attributes,
            ...(list
              ? {
                  entryStageOptionId: crmListEntries.stageOptionId,
                  entryAttributes: crmListEntries.attributes,
                }
              : {}),
          })
          .from(crmCustomRecords);
        const query = list
          ? baseSelect.innerJoin(crmListEntries, listEntryJoin(crmCustomRecords.id)!)
          : baseSelect;
        const rows = await query
          .where(
            and(
              eq(crmCustomRecords.organizationId, ctx.organizationId),
              eq(crmCustomRecords.objectId, obj.id),
              input.ids ? inArray(crmCustomRecords.id, input.ids) : undefined,
              filterSql,
            ),
          )
          .orderBy(...orderBy)
          .limit(MAX_CSV_ROWS);
        for (const r of rows) {
          const entryAttrs =
            list && "entryAttributes" in r
              ? ((r as { entryAttributes?: Record<string, unknown> }).entryAttributes ?? {})
              : {};
          records.push({
            id: r.id,
            title: r.title,
            ...(r.attributes ?? {}),
            ...entryAttrs,
          });
        }
        defaultColumns = [
          "id",
          "title",
          ...objDefs.map((d) => d.key),
          ...listDefs.map((d) => d.key),
        ];
      }

      const columns = input.columns?.length ? input.columns : defaultColumns;
      const matrix = records.map((rec) =>
        columns.map((col) => {
          const clean = col.startsWith("attr:")
            ? col.slice(5)
            : col.startsWith("customAttributes.")
              ? col.slice("customAttributes.".length)
              : col;
          return rec[col] ?? rec[clean] ?? "";
        }),
      );
      return CrmExportCsvResult.parse({
        filename: `${input.targetKind}-export.csv`,
        rowCount: records.length,
        csv: serializeRfc4180Csv(columns, matrix),
      });
    },
  });
}
