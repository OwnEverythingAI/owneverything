/** An amount for display. Action payloads carry exact integer microUSD. */
export const money = (value: number) =>
  `$${(value / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

/** A saved amount as the text of a dollar field. */
export const usdText = (value: number) => String(value / 1_000_000);

/** A dollar field's text as microUSD. An empty or invalid entry is NaN, which the contracts reject. */
export const microUsd = (text: string) =>
  text.trim() === "" ? NaN : Math.round(Number(text) * 1_000_000);

/** A token or action count with digit grouping; an unknown value stays a dash. */
export const count = (value: number | null) =>
  value === null ? "—" : value.toLocaleString("en-US");

export const plural = (value: number, noun: string) =>
  `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;

/** An error's message, ended as a sentence so that another sentence can follow it. */
export const sentence = (text: string) =>
  /[.!?…]$/.test(text.trimEnd()) ? text : `${text.trimEnd()}.`;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;
/** A `YYYY-MM` month as text, such as `December 2026`. */
export function monthText(value: string): string {
  const [year, month] = value.split("-");
  const name = MONTHS[Number(month) - 1];
  return name && year ? `${name} ${year}` : value;
}

export type RunnerKind = "builtin" | "webhook" | "cli";
export const RUNNER_LABEL: Record<RunnerKind, string> = {
  builtin: "Built-in",
  webhook: "Webhook",
  cli: "CLI",
};
