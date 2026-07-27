import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * Automated accessibility baseline (plan task UI-1.5).
 *
 * Scoped to WCAG 2.1 A/AA, which is the level section 7.4 commits to. Only
 * violations at serious or critical impact fail the build: axe's minor
 * findings are frequently advisory, and a suite that fails on all of them gets
 * muted, which is worse than one that reliably catches real barriers.
 */
const ROUTES = [
  { path: "/", name: "Overview" },
  { path: "/runs", name: "Active runs" },
  { path: "/reviews", name: "Review inbox" },
  { path: "/artifacts", name: "Artifacts" },
  { path: "/experiments", name: "Experiments" },
  { path: "/runtimes", name: "Runtimes" },
  { path: "/studio", name: "Workflow studio" },
  { path: "/projects", name: "Projects" },
];

for (const route of ROUTES) {
  test(`${route.name} has no serious accessibility violations`, async ({ page }) => {
    await page.goto(route.path);
    await page.waitForLoadState("networkidle");

    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    const blocking = results.violations.filter((violation) => ["serious", "critical"].includes(violation.impact ?? ""));

    expect(
      blocking.map((violation) => `${violation.id} (${violation.impact}): ${violation.nodes.length} node(s) — ${violation.helpUrl}`),
      `Accessibility violations on ${route.path}`,
    ).toEqual([]);
  });
}

test("the shell is keyboard reachable from the skip link", async ({ page }) => {
  await page.goto("/");
  await page.keyboard.press("Tab");
  // Skip-to-content must be the first stop, before any navigation link.
  await expect(page.locator(":focus")).toHaveText(/skip to main content/i);
});

test("the command palette opens and closes from the keyboard", async ({ page }) => {
  await page.goto("/");
  // The shortcut is bound in an effect, so wait until the shell is interactive.
  // Pressing on the raw document races React's listener registration.
  await expect(page.getByLabel("Open command palette")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await expect(page.getByLabel("Command search")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
});
