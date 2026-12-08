const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE = ALPHABET.length; // 36
const MID = Math.floor(BASE / 2); // 18 ('i')
const RANK_RE = /^[0-9a-z]+$/;

/**
 * Computes a lowercase base-36 fractional-index string strictly between
 * `after` and `before`. Uses `[0-9a-z]` so JS UTF-16 `<` matches Postgres
 * collation order (`C` and `en_US.UTF-8`).
 */
export function rankBetween(after: string | null, before: string | null): string {
  if (after === null && before === null) return "a0";
  if (after !== null && !RANK_RE.test(after)) {
    throw new Error(`Invalid rank: ${after}`);
  }
  if (before !== null && !RANK_RE.test(before)) {
    throw new Error(`Invalid rank: ${before}`);
  }
  if (after !== null && before !== null && after >= before) {
    throw new Error(`Cannot rank between ${after} and ${before}: after >= before`);
  }

  if (after !== null && before === null) {
    for (let i = after.length - 1; i >= 0; i--) {
      const idx = ALPHABET.indexOf(after[i]!);
      if (idx < BASE - 1) {
        const nextChar = ALPHABET[idx + 1]!;
        return `${after.slice(0, i)}${nextChar}${i < after.length - 1 ? "1" : ""}`;
      }
    }
    return `${after}${ALPHABET[MID]!}`;
  }

  if (after === null && before !== null) {
    for (let i = 0; i < before.length; i++) {
      const idx = ALPHABET.indexOf(before[i]!);
      if (idx > 1) {
        const mid = Math.floor(idx / 2);
        return `${before.slice(0, i)}${ALPHABET[mid]!}`;
      }
      if (idx === 1) {
        return `${before.slice(0, i)}0${ALPHABET[MID]!}`;
      }
    }
    throw new Error(`No rank exists before ${before}`);
  }

  const a = after!;
  const b = before!;
  let prefix = "";
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const aHas = i < a.length;
    const ca = aHas ? ALPHABET.indexOf(a[i]!) : 0;
    const cb = ALPHABET.indexOf(b[i]!);
    if (aHas && ca === cb) {
      prefix += a[i]!;
      continue;
    }
    if (!aHas) {
      if (cb > 1) {
        const mid = Math.floor(cb / 2);
        return `${prefix}${ALPHABET[mid]!}`;
      }
      if (cb === 1) {
        return `${prefix}0${ALPHABET[MID]!}`;
      }
      if (i + 1 < b.length) {
        return `${prefix}0`;
      }
      throw new Error(`No rank exists between ${a} and ${b}`);
    }
    if (cb - ca > 1) {
      const mid = Math.floor((ca + cb) / 2);
      return `${prefix}${ALPHABET[mid]!}`;
    }
    let suffix = a[i]!;
    for (let j = i + 1; ; j++) {
      if (j >= a.length) {
        return `${prefix}${suffix}${ALPHABET[MID]!}`;
      }
      const cj = ALPHABET.indexOf(a[j]!);
      if (cj < BASE - 1) {
        const mid = Math.floor((cj + BASE) / 2);
        return `${prefix}${suffix}${ALPHABET[mid]!}`;
      }
      suffix += a[j]!;
    }
  }
  throw new Error(`No rank exists between ${a} and ${b}`);
}
