import { z } from "zod";
import { RecordReference } from "./records.ts";

/**
 * Operating reports (ADR 0055). A report is a query: it is computed on
 * request from the owning modules' public read actions with the caller's
 * permissions and is never stored. `null` always means "no data", never zero.
 */
export const ReportId = z.enum([
  "issues",
  "support",
  "sales",
  "operations",
  "messages",
  "documents",
]);
export const ReportArea = z.enum(["work", "customers", "operations", "workspace"]);
export const REPORT_MAX_WEEKS = 26;

export const ReportWindowInput = z.strictObject({
  /** Number of UTC weeks, ending with the week that contains `through`. */
  weeks: z.number().int().min(1).max(REPORT_MAX_WEEKS).default(12),
  /** A UTC calendar date, not in the future. Defaults to today. */
  through: z.iso.date().optional(),
});
export const ReportPeriod = z.strictObject({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
});
export const ReportWindow = ReportPeriod.extend({
  weeks: z.number().int().positive(),
  /** True when the window ends now, partway through its last week. */
  partial: z.boolean(),
});

/** `percent` values run from 0 to 100. */
export const ReportUnit = z.enum(["count", "hours", "money", "percent"]);
/** Money values are integer minor units of `currency`; never mixed across currencies. */
const valueFields = {
  unit: ReportUnit,
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  /** Labelled as an estimate wherever it is shown. */
  estimate: z.boolean(),
};
const described = {
  key: z.string().regex(/^[a-z0-9-]{1,60}$/),
  title: z.string(),
  /** What is counted, over which records and time. Shown with the number. */
  definition: z.string(),
};
const value = z.number().nullable();

export const ReportTile = z.strictObject({
  ...described,
  ...valueFields,
  value,
  /** Same measure over the previous window; null when not comparable or no data. */
  previous: value,
  /** Whether the measure covers the window (false: a current snapshot). */
  windowed: z.boolean(),
  /** Direction that reads as an improvement, or null when neither does. */
  better: z.enum(["higher", "lower"]).nullable(),
});
/**
 * Weekly series sharing one axis. `lines` overlays up to three series;
 * `multiples` draws one small chart per series on a shared scale.
 */
export const ReportSeries = z.strictObject({
  ...described,
  ...valueFields,
  form: z.enum(["lines", "multiples"]),
  /** Monday dates of the window's weeks, oldest first. */
  weeks: z.array(z.iso.date()),
  lines: z.array(
    z.strictObject({
      key: z.string(),
      label: z.string(),
      estimate: z.boolean(),
      /** One per week; null for a week before any record existed. */
      values: z.array(value),
    }),
  ),
});
export const ReportBars = z.strictObject({
  ...described,
  ...valueFields,
  windowed: z.boolean(),
  rows: z.array(
    z.strictObject({
      key: z.string(),
      label: z.string(),
      value,
      detail: z.string().nullable(),
    }),
  ),
});
export const ReportTable = z.strictObject({
  ...described,
  windowed: z.boolean(),
  /** Heading of the row-label column. */
  rowHeader: z.string(),
  columns: z.array(z.strictObject({ key: z.string(), label: z.string() })),
  rows: z.array(
    z.strictObject({ key: z.string(), label: z.string(), values: z.array(value) }),
  ),
});
export const ReportList = z.strictObject({
  ...described,
  windowed: z.boolean(),
  rows: z.array(
    z.strictObject({
      key: z.string(),
      label: z.string(),
      detail: z.string(),
      reference: RecordReference.nullable(),
      /** An ISO instant shown as an age, such as a recorded creation time. */
      at: z.iso.datetime({ offset: true }).nullable(),
    }),
  ),
});

export const ReportResult = z.strictObject({
  report: ReportId,
  title: z.string(),
  window: ReportWindow,
  previous: ReportPeriod,
  generatedAt: z.iso.datetime({ offset: true }),
  tiles: z.array(ReportTile),
  series: z.array(ReportSeries),
  bars: z.array(ReportBars),
  tables: z.array(ReportTable),
  lists: z.array(ReportList),
  /** Bounds, omissions and estimates, in plain language. */
  notes: z.array(z.string()),
});

export const ReportAvailability = z.strictObject({
  report: ReportId,
  area: ReportArea,
  title: z.string(),
  /**
   * `not_installed`: a module it depends on is not in this installation, or
   * its app is not enabled in this workspace.
   * `not_permitted`: the caller lacks a permission in `requires`.
   */
  status: z.enum(["available", "not_installed", "not_permitted"]),
  modules: z.array(z.string()),
  /** The union of the underlying read actions' permissions. */
  requires: z.array(z.string()),
  missing: z.array(z.string()),
});
export const ReportCatalog = z.strictObject({
  reports: z.array(ReportAvailability),
  /** Reports this version cannot produce honestly, with the reason. */
  omitted: z.array(z.strictObject({ title: z.string(), reason: z.string() })),
});

export const ReportExportInput = ReportWindowInput.extend({ report: ReportId });
export const REPORT_CSV_COLUMNS = [
  "report",
  "section",
  "kind",
  "series",
  "period_start",
  "label",
  "value",
  "previous_value",
  "unit",
  "currency",
  "estimate",
  "window_from",
  "window_to",
  "definition",
] as const;
export const ReportExport = z.strictObject({
  filename: z.string(),
  contentType: z.literal("text/csv"),
  /** Data rows, excluding the header. */
  rows: z.number().int().nonnegative(),
  csv: z.string(),
});

export const ReportHeadlines = z.strictObject({
  window: ReportWindow,
  tiles: z
    .array(z.strictObject({ report: ReportId, tile: ReportTile }))
    .max(3),
});
