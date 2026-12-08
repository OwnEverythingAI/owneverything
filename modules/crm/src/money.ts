/** Money stays in integer minor units (number or decimal string); no floating-point sums. */
export function fractionDigits(currency: string) {
  try {
    return (
      new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}
export function formatMinor(value: number | string, currency: string) {
  const minor = BigInt(value);
  if (!/^[A-Z]{3}$/.test(currency)) return `${minor.toString()} minor units · ${currency}`;
  const digits = fractionDigits(currency);
  const scale = 10n ** BigInt(digits);
  const whole = minor / scale;
  const fraction = (minor % scale).toString().padStart(digits, "0");
  const symbol =
    new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
    })
      .formatToParts(0)
      .find((part) => part.type === "currency")?.value ?? currency;
  return `${symbol}${new Intl.NumberFormat("en-US").format(whole)}${digits ? `.${fraction}` : ""}`;
}
/** Compact whole-unit form for dense columns, e.g. $12.4K. */
export function formatMinorCompact(value: number | string, currency: string) {
  const digits = fractionDigits(currency);
  const whole = Number(BigInt(value) / 10n ** BigInt(digits));
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(whole);
}
