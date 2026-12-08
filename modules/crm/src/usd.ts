/** Keep minor-unit amounts exact through the text editor, including large values. */
export function parseUsdAmount(value: string): number {
  if (value.length > 20 || !/^\d+(\.\d{1,2})?$/.test(value))
    throw new Error("Enter a dollar amount with at most two decimal places");
  const [whole = "0", fraction = ""] = value.split(".");
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("Amount is too large");
  return Number(minor);
}
export function formatUsdAmount(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}
