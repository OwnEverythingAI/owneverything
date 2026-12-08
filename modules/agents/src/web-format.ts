export const dateText = (value: string) => new Date(value).toLocaleString();
/** Display only; money inputs and action payloads use exact integer microUSD. */
export const money = (value: number) =>
  `$${(value / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
