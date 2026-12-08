import { test } from "node:test";
import assert from "node:assert/strict";
import { estimatedCost, summarizeBudgetLedger } from "./management.ts";
test("budget costs use a single integer ceiling after summing both token categories", () => {
  assert.equal(estimatedCost(1, 1, 1, 1), 1);
  assert.equal(estimatedCost(100_000, 4096, 2_000_000, 4_000_000), 216384);
  assert.equal(estimatedCost(100, 20, 2_000_000, 4_000_000), 280);
});
test("large reconciled costs keep exact admission totals while JSON display stays safe", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const usage = summarizeBudgetLedger([
    { status: "reconciled", reservedMicroUsd: 10, costMicroUsd: max },
    { status: "settled", reservedMicroUsd: 10, costMicroUsd: 1 },
    { status: "uncertain", reservedMicroUsd: 20, costMicroUsd: 0 },
  ]);
  assert.equal(usage.totalMicroUsd, BigInt(max) + 21n);
  assert.equal(usage.spentMicroUsd, max);
  assert.equal(usage.heldMicroUsd, 20);
  assert.equal(usage.totalsCapped, true);
  assert.ok(
    usage.totalMicroUsd > BigInt(max),
    "A maximum-sized budget must still reject a zero-priced new request",
  );
  const normal = summarizeBudgetLedger([
    { status: "reserved", reservedMicroUsd: 42, costMicroUsd: null },
    { status: "settled", reservedMicroUsd: 10, costMicroUsd: 5 },
  ]);
  assert.equal(normal.totalMicroUsd, 47n);
  assert.equal(normal.spentMicroUsd, 5);
  assert.equal(normal.heldMicroUsd, 42);
  assert.equal(normal.totalsCapped, false);
});
