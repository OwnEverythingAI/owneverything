import type { z } from "zod";
import type { ReportTile, ReportUnit } from "@owneverything/contracts";

type Unit = z.infer<typeof ReportUnit>;

export const NO_DATA = "No data";

function fractionDigits(currency: string) {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency })
      .resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Minor units to a currency amount; one currency at a time, never converted. */
export function money(minor: number, currency: string, compact = false) {
  const digits = fractionDigits(currency);
  const major = minor / 10 ** digits;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      ...(compact
        ? { notation: "compact", maximumFractionDigits: 1 }
        : {
            maximumFractionDigits: digits,
            minimumFractionDigits: minor % 10 ** digits === 0 ? 0 : digits,
          }),
    }).format(major);
  } catch {
    return `${major.toLocaleString("en-US")} ${currency}`;
  }
}

export function hours(value: number) {
  if (value < 1) return `${Math.round(value * 60)} min`;
  if (value < 48) return `${value.toFixed(value < 10 ? 1 : 0)} h`;
  const days = value / 24;
  return `${days.toFixed(days < 10 ? 1 : 0)} days`;
}

export function formatValue(
  value: number | null,
  unit: Unit,
  currency: string | null,
  compact = false,
) {
  if (value === null) return NO_DATA;
  if (unit === "money" && currency) return money(value, currency, compact);
  if (unit === "hours") return hours(value);
  if (unit === "percent") return `${Math.round(value)}%`;
  return compact && value >= 10_000
    ? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value)
    : value.toLocaleString("en-US");
}

/** Axis ticks: clean round steps from zero, compact from 1,000. */
export function ticks(max: number, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ??
    10 * magnitude;
  const top = Math.ceil(max / step) * step;
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

export function tickLabel(value: number, unit: Unit, currency: string | null) {
  if (unit === "money" && currency) return money(value, currency, true);
  if (unit === "hours") return hours(value);
  if (unit === "percent") return `${value}%`;
  return new Intl.NumberFormat("en-US", { notation: "compact" }).format(value);
}

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const full = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
export const weekLabel = (week: string) => day.format(new Date(`${week}T00:00:00Z`));
export function weekRange(week: string) {
  const start = new Date(`${week}T00:00:00Z`);
  const end = new Date(start.getTime() + 6 * 86_400_000);
  return `Week of ${full.format(start)} to ${day.format(end)}`;
}
export function periodLabel(period: { from: string; to: string }) {
  // `to` is exclusive; show the last instant's date.
  const last = new Date(Date.parse(period.to) - 1);
  return `${full.format(new Date(period.from))} to ${full.format(last)}`;
}

/** The change against the previous window, or null when either side has no data. */
export function delta(tile: z.infer<typeof ReportTile>) {
  if (!tile.windowed || tile.value === null || tile.previous === null) return null;
  const change = tile.value - tile.previous;
  const percent =
    tile.previous === 0 ? null : Math.round((change / tile.previous) * 100);
  const tone =
    change === 0 || tile.better === null
      ? "neutral"
      : (change > 0) === (tile.better === "higher")
        ? "good"
        : "bad";
  const size =
    tile.unit === "percent"
      ? `${Math.round(Math.abs(change))} pts`
      : formatValue(Math.abs(change), tile.unit, tile.currency, true);
  return {
    change,
    tone,
    text:
      change === 0
        ? "No change"
        : `${change > 0 ? "+" : "−"}${percent === null || tile.unit !== "count" ? size : `${size} (${Math.abs(percent)}%)`}`,
  };
}

export function age(at: string, now = Date.now()) {
  const days = Math.floor((now - Date.parse(at)) / 86_400_000);
  if (days < 1) return "today";
  if (days === 1) return "1 day";
  return `${days.toLocaleString("en-US")} days`;
}
