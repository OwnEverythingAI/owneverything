import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeOpenPipeline } from "./home-pulse.tsx";

const deal = (
  overrides: Partial<Parameters<typeof summarizeOpenPipeline>[0][number]>,
) => ({
  id: "00000000-0000-4000-8000-000000000001",
  version: 1,
  name: "Starter Deal",
  companyId: "00000000-0000-4000-8000-000000000002",
  contactId: null,
  valueMinor: 250000,
  currency: "USD",
  stage: "proposal" as const,
  stageKey: "proposal",
  stageCategory: "open" as const,
  ownerId: null,
  expectedCloseDate: null,
  probability: 50,
  source: null,
  lostReason: null,
  contactRoles: [],
  attributes: {},
  ...overrides,
});

test("summarizeOpenPipeline ignores won/lost deals and formats single currency cleanly", () => {
  const summary = summarizeOpenPipeline([
    deal({ valueMinor: 150000, stageCategory: "open" }),
    deal({ valueMinor: 350000, stageCategory: "open" }),
    deal({ valueMinor: 900000, stageCategory: "won", stage: "won" }),
    deal({ valueMinor: 500000, stageCategory: "lost", stage: "lost" }),
  ]);
  assert.equal(summary.openCount, 2);
  assert.match(summary.headline, /5,000/);
  assert.equal(summary.detail, "2 open deals");
});

test("summarizeOpenPipeline handles empty and multi-currency pipelines", () => {
  const empty = summarizeOpenPipeline([
    deal({ stageCategory: "won", stage: "won" }),
  ]);
  assert.equal(empty.openCount, 0);
  assert.equal(empty.headline, "$0");

  const multi = summarizeOpenPipeline([
    deal({ currency: "USD", valueMinor: 100000 }),
    deal({ currency: "EUR", valueMinor: 200000 }),
  ]);
  assert.equal(multi.openCount, 2);
  assert.equal(multi.headline, "2 open deals");
  assert.equal(multi.detail, "2 currencies active");
});
