import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  use: {
    baseURL: "http://localhost:3456",
    // Deterministic rendering for the UI-0.1 visual baseline.
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  },
  expect: {
    toHaveScreenshot: {
      // Font hinting and sub-pixel antialiasing differ between machines; a
      // small tolerance keeps the baseline useful instead of permanently red.
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
      caret: "hide",
    },
  },
  // Keep baselines beside the specs rather than in the default
  // `*-snapshots/<platform>/` layout, so they are easy to review in a diff.
  snapshotPathTemplate: "{testDir}/screenshots/{arg}{ext}",
  webServer: {
    command: "NODE_ENV=production npx tsx server/index.ts",
    port: 3456,
    reuseExistingServer: true,
  },
});
