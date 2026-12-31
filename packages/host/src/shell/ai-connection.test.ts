import assert from "node:assert/strict";
import test from "node:test";
import { buildDesktopStartThreadUrl } from "./ai-connection.tsx";

test("buildDesktopStartThreadUrl encodes prompt and title and enforces bounds", () => {
  const full = buildDesktopStartThreadUrl(
    "  Add a $20,000 deal for Northwind.\nSearch first.  ",
    "Ask your AI to add them",
  );
  const parsed = new URL(full);
  assert.equal(parsed.protocol, "oe-desktop:");
  assert.equal(parsed.hostname, "start-thread");
  assert.equal(
    parsed.searchParams.get("prompt"),
    "Add a $20,000 deal for Northwind.\nSearch first.",
  );
  assert.equal(parsed.searchParams.get("title"), "Ask your AI to add them");

  assert.equal(buildDesktopStartThreadUrl("   ", "  "), "oe-desktop://start-thread");

  const longUrl = new URL(
    buildDesktopStartThreadUrl("a".repeat(5000), "t".repeat(300)),
  );
  assert.equal(longUrl.searchParams.get("prompt")?.length, 4000);
  assert.equal(longUrl.searchParams.get("title")?.length, 160);
});
