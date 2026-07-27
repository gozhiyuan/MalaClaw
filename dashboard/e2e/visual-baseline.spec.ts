import { test, expect } from "@playwright/test";

/**
 * UI-0.1: pre-redesign visual baseline.
 *
 * These snapshots capture the dashboard as it looks TODAY. The redesign
 * intends to replace these visuals, so a diff here is expected once the new
 * shell lands — the point is that the replacement must be a deliberate,
 * reviewed snapshot update rather than accidental drift while migrating pages
 * one at a time.
 *
 * Regenerate deliberately with:
 *   npx playwright test visual-baseline --update-snapshots
 */

/** Hide anything that legitimately changes between runs. */
async function stabilize(page: import("@playwright/test").Page): Promise<void> {
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        transition: none !important;
        animation: none !important;
      }
      /* Timestamps, elapsed timers and token counters move on their own. */
      [data-volatile], time { visibility: hidden !important; }
    `,
  });
  // Let queries settle so the shot is of loaded content, not a spinner.
  await page.waitForLoadState("networkidle");
}

const PAGES = [
  { name: "overview", path: "/", fullPage: true },
  { name: "projects", path: "/projects", fullPage: true },
  // Starters lists 36 demo cards; a full-page shot is ~1 MB of binary in git
  // and no more informative than the layout above the fold.
  { name: "starters", path: "/starters", fullPage: false },
  { name: "config", path: "/config", fullPage: true },
  { name: "runs", path: "/runs", fullPage: true },
] as const;

for (const target of PAGES) {
  test(`visual baseline: ${target.name}`, async ({ page }) => {
    await page.goto(target.path);
    await expect(page.locator("main, nav").first()).toBeVisible();
    await stabilize(page);
    await expect(page).toHaveScreenshot(`${target.name}.png`, { fullPage: target.fullPage });
  });
}

test("visual baseline: narrow viewport", async ({ page }) => {
  // The current shell has limited responsive behavior (§2.1). Capturing it
  // makes the improvement measurable rather than asserted.
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto("/");
  await stabilize(page);
  await expect(page).toHaveScreenshot("overview-narrow.png", { fullPage: true });
});

test("LongWrite extension tab, when the extension is installed", async ({ page }) => {
  await page.goto("/");
  const link = page.locator("nav a", { hasText: /longwrite/i });
  test.skip((await link.count()) === 0, "LongWrite dashboard extension is not installed");
  await link.first().click();
  await stabilize(page);
  await expect(page).toHaveScreenshot("longwrite.png", { fullPage: true });
});
