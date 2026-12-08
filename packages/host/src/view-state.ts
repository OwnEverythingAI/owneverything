import { z } from "zod";

const ViewValue = z.record(z.string().max(100), z.json());
const maxLength = 12_000;

/** Ignore malformed shared links; a module validates its own fields afterwards. */
export function readViewState(value: unknown): Record<string, unknown> {
  const parsed = ViewValue.safeParse(value);
  return parsed.success && JSON.stringify(parsed.data).length <= maxLength
    ? parsed.data
    : {};
}

export function replaceViewState(
  search: Record<string, unknown>,
  module: string,
  value: Readonly<Record<string, unknown>>,
) {
  const parsed = ViewValue.parse(value);
  if (JSON.stringify(parsed).length > maxLength)
    throw new Error("View state is too large for a workspace link");
  const next = { ...search };
  const key = `view.${module}`;
  if (Object.keys(parsed).length) next[key] = parsed;
  else delete next[key];
  return next;
}
