import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUsdAmount, formatUsdAmount } from "./usd.ts";
test("USD editor preserves cents at the contract limit and rejects ambiguous precision", () => {
  assert.equal(parseUsdAmount("1.01"), 101);
  assert.equal(parseUsdAmount("0.1"), 10);
  assert.equal(
    parseUsdAmount(formatUsdAmount(Number.MAX_SAFE_INTEGER)),
    Number.MAX_SAFE_INTEGER,
  );
  for (const amount of ["1.001", "-1", "1e3", "90071992547409.92"])
    assert.throws(() => parseUsdAmount(amount));
});
