export function currencyFractionDigits(currency: string): number {
  try {
    const digits = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    }).resolvedOptions().maximumFractionDigits;
    return typeof digits === "number" && Number.isInteger(digits) && digits >= 0
      ? digits
      : 2;
  } catch {
    return 2;
  }
}

export function formatMinorUnits(amountMinor: number, currency: string): string {
  const digits = currencyFractionDigits(currency);
  const divisor = 10 ** digits;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(amountMinor / divisor);
  } catch {
    return `${(amountMinor / divisor).toFixed(digits)} ${currency}`;
  }
}

export function parseMajorUnitsToMinor(
  raw: string,
  currency: string,
): number | null {
  const trimmed = raw.trim();
  const digits = currencyFractionDigits(currency);
  const pattern =
    digits === 0
      ? /^\d+$/
      : new RegExp(`^\\d+(?:\\.\\d{1,${digits}})?$`);
  if (!pattern.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const multiplier = 10 ** digits;
  const minor =
    Number(whole) * multiplier +
    (digits === 0 ? 0 : Number(frac.padEnd(digits, "0")));
  return Number.isSafeInteger(minor) && minor >= 0 ? minor : null;
}
