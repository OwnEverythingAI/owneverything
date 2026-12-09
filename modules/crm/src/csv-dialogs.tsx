import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CrmExportCsvResult,
  CrmImportCsvResult,
  CrmTargetKind,
  type CrmFilterGroup,
  type CrmSortSpec,
} from "@owneverything/contracts";
import { errorText, type ActionClient, type ModulePageProps } from "@owneverything/core/web";
import { createIdempotencyKey } from "@owneverything/ui";
import type { CrmAttributeDef } from "./web-data.ts";

function splitCsvHeaderLine(csvText: string): string[] {
  const clean = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  const firstLineEnd = clean.search(/\r?\n/);
  const headerLine = firstLineEnd === -1 ? clean : clean.slice(0, firstLineEnd);
  if (!headerLine.trim()) return [];
  const cells: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (headerLine[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells.filter(Boolean);
}

export async function exportCsvFile(
  actions: ActionClient,
  input: {
    targetKind: z.infer<typeof CrmTargetKind>;
    objectId?: string;
    listId?: string;
    filter?: z.infer<typeof CrmFilterGroup>;
    sort?: z.infer<typeof CrmSortSpec>;
    ids?: string[];
  },
): Promise<{ filename: string; rowCount: number }> {
  const result = CrmExportCsvResult.parse(
    await actions.execute("crm.export.csv", input),
  );
  if (typeof document !== "undefined") {
    const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }
  return { filename: result.filename, rowCount: result.rowCount };
}

/** What an import of each kind holds, and a sample whose headers map on their own. */
const importSample = {
  company: { noun: "companies", csv: "name,domain,industry\nAcme Corp,acme.example,Software" },
  contact: {
    noun: "contacts",
    csv: "name,email,title,company domain\nAlex Morgan,alex@acme.example,Operations lead,acme.example",
  },
  deal: {
    noun: "deals",
    csv: "name,company domain,amount,stage\nAnnual renewal,acme.example,4250.00,discovery",
  },
  custom_record: { noun: "records", csv: "title\nFirst record" },
} as const;

export function ImportCsvDialog({
  open,
  onClose,
  actions,
  targetKind,
  objectId,
  attributes,
  Dialog = "dialog",
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  targetKind: z.infer<typeof CrmTargetKind>;
  objectId?: string;
  attributes: readonly CrmAttributeDef[];
  Dialog?: ModulePageProps["Dialog"];
  onImported: (summary: z.infer<typeof CrmImportCsvResult>) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [csvText, setCsvText] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [duplicatePolicy, setDuplicatePolicy] = useState<
    "skip" | "update" | "create"
  >("skip");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<z.infer<typeof CrmImportCsvResult> | null>(
    null,
  );

  const targetFieldOptions = useMemo(() => {
    const builtins: { value: string; label: string }[] =
      targetKind === "company"
        ? [
            { value: "name", label: "Name" },
            { value: "domain", label: "Domain" },
            { value: "industry", label: "Industry" },
            { value: "sizeBand", label: "Size band" },
            { value: "description", label: "Description" },
          ]
        : targetKind === "contact"
          ? [
              { value: "displayName", label: "Name" },
              { value: "email", label: "Email" },
              { value: "title", label: "Title" },
              { value: "companyDomain", label: "Company domain" },
            ]
          : targetKind === "deal"
            ? [
                { value: "name", label: "Name" },
                { value: "companyDomain", label: "Company domain" },
                { value: "amount", label: "Amount" },
                { value: "currency", label: "Currency" },
                { value: "stageKey", label: "Stage" },
                { value: "source", label: "Source" },
                { value: "expectedCloseDate", label: "Expected close date" },
              ]
            : [{ value: "title", label: "Title" }];
    const custom = attributes
      .filter((a) => !a.archivedAt)
      .map((a) => ({
        value: `customAttributes.${a.key}`,
        label: `${a.label} (custom)`,
      }));
    return [...builtins, ...custom];
  }, [targetKind, attributes]);

  const headers = useMemo(() => splitCsvHeaderLine(csvText), [csvText]);

  useEffect(() => {
    if (!headers.length) return;
    setMapping((prev) => {
      const next: Record<string, string> = {};
      for (const h of headers) {
        if (prev[h]) {
          next[h] = prev[h]!;
          continue;
        }
        const norm = h.toLowerCase().replace(/[^a-z0-9]/g, "");
        const match = targetFieldOptions.find(
          (opt) =>
            opt.value.toLowerCase().replace(/^customattributes\./, "") ===
              norm ||
            opt.label
              .replace(/\s*\(custom\)$/i, "")
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "") === norm,
        );
        if (match) next[h] = match.value;
      }
      return next;
    });
  }, [headers, targetFieldOptions]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setCsvText("");
      setMapping({});
      setDuplicatePolicy("skip");
      setError("");
      setResult(null);
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!csvText.trim() || importing) return;
    setImporting(true);
    setError("");
    setResult(null);
    try {
      const cleanMapping = Object.fromEntries(
        Object.entries(mapping).filter(([, target]) => Boolean(target)),
      );
      const res = CrmImportCsvResult.parse(
        await actions.execute(
          "crm.import.csv",
          {
            targetKind,
            ...(targetKind === "custom_record" && objectId ? { objectId } : {}),
            csv: csvText,
            mapping: cleanMapping,
            duplicatePolicy,
          },
          createIdempotencyKey(),
        ),
      );
      setResult(res);
      onImported(res);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-import-csv-title"
      className="record-dialog"
      onCancel={(e) => {
        if (importing) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-import-csv-title">Import CSV</h2>
        <p className="record-caption">
          Upload or paste {importSample[targetKind].noun} as CSV with a header row. Each import
          takes up to 1,000 rows.
        </p>
        <fieldset className="record-fields">
          <label>
            Choose CSV file
            <input
              type="file"
              accept=".csv,text/csv"
              disabled={importing}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void file.text().then((txt) => setCsvText(txt));
              }}
            />
          </label>
          <label>
            CSV data
            <textarea
              aria-label="CSV content"
              rows={5}
              required
              disabled={importing}
              placeholder={importSample[targetKind].csv}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
            />
          </label>
          <label>
            Duplicate handling
            <select
              aria-label="Duplicate policy"
              value={duplicatePolicy}
              disabled={importing}
              onChange={(e) =>
                setDuplicatePolicy(
                  e.target.value as "skip" | "update" | "create",
                )
              }
            >
              <option value="skip">Skip existing duplicates</option>
              <option value="update">Update matching records</option>
              <option value="create">Create new records anyway</option>
            </select>
          </label>
          {headers.length > 0 && (
            <div className="crm-csv-mapping" aria-label="Column mapping">
              {headers.map((h) => (
                <div key={h} className="crm-csv-map-row">
                  <span>{h}</span>
                  <select
                    aria-label={`Map ${h}`}
                    value={mapping[h] ?? ""}
                    disabled={importing}
                    onChange={(e) =>
                      setMapping((prev) => ({ ...prev, [h]: e.target.value }))
                    }
                  >
                    <option value="">Ignore column</option>
                    {targetFieldOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          )}
        </fieldset>
        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={importing}
            onClick={onClose}
          >
            Close
          </button>
          <button
            type="submit"
            className="primary"
            disabled={importing || !csvText.trim()}
          >
            {importing ? "Importing…" : "Import rows"}
          </button>
          {result && (
            <p role="status" className="notice">
              Imported: {result.created} created, {result.updated} updated,{" "}
              {result.skipped} skipped.
              {result.errors.length > 0 &&
                ` First error (row ${result.errors[0]!.row}): ${result.errors[0]!.message}`}
            </p>
          )}
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}
