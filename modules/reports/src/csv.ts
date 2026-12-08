import type { z } from "zod";
import { REPORT_CSV_COLUMNS, type ReportResult } from "@owneverything/contracts";

type Column = (typeof REPORT_CSV_COLUMNS)[number];
type Row = Partial<Record<Column, string | number | boolean | null>>;

/** Quote every field; neutralize spreadsheet formulas in text cells. */
function field(value: string | number | boolean | null | undefined) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

/**
 * The rows behind one report in long format: one line per tile, weekly value,
 * bar, table cell and list entry. Empty `value` means no data, never zero.
 * Money is in integer minor units of `currency`.
 */
export function reportCsv(report: z.infer<typeof ReportResult>) {
  const base = {
    report: report.report,
    window_from: report.window.from,
    window_to: report.window.to,
  };
  const rows: Row[] = [];
  for (const t of report.tiles)
    rows.push({
      ...base,
      section: t.key,
      kind: "tile",
      label: t.title,
      value: t.value,
      previous_value: t.previous,
      unit: t.unit,
      currency: t.currency,
      estimate: t.estimate,
      definition: t.definition,
    });
  for (const s of report.series)
    for (const line of s.lines)
      line.values.forEach((value, i) =>
        rows.push({
          ...base,
          section: s.key,
          kind: "week",
          series: line.label,
          period_start: s.weeks[i] ?? null,
          value,
          unit: s.unit,
          currency: s.currency,
          estimate: s.estimate || line.estimate,
          definition: s.definition,
        }),
      );
  for (const b of report.bars)
    for (const row of b.rows)
      rows.push({
        ...base,
        section: b.key,
        kind: "bar",
        series: b.title,
        label: row.detail ? `${row.label} (${row.detail})` : row.label,
        value: row.value,
        unit: b.unit,
        currency: b.currency,
        estimate: b.estimate,
        definition: b.definition,
      });
  for (const t of report.tables)
    for (const row of t.rows)
      t.columns.forEach((column, i) =>
        rows.push({
          ...base,
          section: t.key,
          kind: "cell",
          series: row.label,
          label: column.label,
          value: row.values[i] ?? null,
          unit: "count",
          estimate: false,
          definition: t.definition,
        }),
      );
  for (const l of report.lists)
    for (const row of l.rows)
      rows.push({
        ...base,
        section: l.key,
        kind: "item",
        series: row.detail,
        period_start: row.at,
        label: row.label,
        unit: "count",
        estimate: false,
        definition: l.definition,
      });
  const lines = [
    REPORT_CSV_COLUMNS.map(field).join(","),
    ...rows.map((row) => REPORT_CSV_COLUMNS.map((c) => field(row[c])).join(",")),
  ];
  return {
    filename: `${report.report}-report-${report.window.from.slice(0, 10)}-to-${report.window.to.slice(0, 10)}.csv`,
    contentType: "text/csv" as const,
    rows: rows.length,
    csv: `${lines.join("\r\n")}\r\n`,
  };
}
