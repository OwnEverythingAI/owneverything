import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

export function loadPlaywrightChromium(repoRoot) {
  const webPkgJson = path.join(repoRoot, "apps/web/package.json");
  const req = createRequire(webPkgJson);
  const pw = req("@playwright/test");
  if (!pw?.chromium || typeof pw.chromium.launch !== "function") {
    throw new Error("Loaded @playwright/test without chromium.launch");
  }
  return pw.chromium;
}

export async function launchChromium(repoRoot, { headless = true } = {}) {
  const chromium = loadPlaywrightChromium(repoRoot);
  return chromium.launch({ headless });
}

export async function createObservedPage(browser, { viewport = { width: 1280, height: 800 }, javaScriptEnabled = true, colorScheme = "light" } = {}) {
  const context = await browser.newContext({
    viewport,
    javaScriptEnabled,
    colorScheme,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const actionResponses = [];

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("response", async (res) => {
    if (res.url().includes("/api/actions")) {
      try {
        actionResponses.push(await res.text());
      } catch {
        // Ignore aborted bodies
      }
    }
  });

  return {
    context,
    page,
    pageErrors,
    consoleErrors,
    actionResponses,
    assertClean() {
      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join("; ")}`);
    },
    async close() {
      await context.close();
    },
  };
}

export async function loginViaBrowser(page, baseUrl, email, password) {
  await page.goto(`${baseUrl}/login`, { waitUntil: "networkidle" });
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { name: "Current work" }).waitFor({ state: "visible", timeout: 15_000 });
}

export async function checkNoHorizontalOverflow(page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
}
