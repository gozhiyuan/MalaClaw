import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modulePalette, preflightManifest, saveManifest } from "../services/studio.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

const VALID = `version: 1
project:
  id: studio-fixture
  attached_agents: [architect]
workflow:
  ir_version: 2
  stages:
    - id: analyze
      owner: architect
      outputs:
        - reports/analysis.md
`;

async function workspace(manifest = VALID): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-studio-")); dirs.push(dir);
  await fs.writeFile(path.join(dir, "malaclaw.yaml"), manifest, "utf8");
  return dir;
}

describe("studio preflight", () => {
  it("accepts a valid manifest and returns engine-normalized YAML", async () => {
    const dir = await workspace();
    const result = await preflightManifest(VALID, dir);
    expect(result.valid).toBe(true);
    expect(result.normalized).toContain("studio-fixture");
    // Normalization is what gets written, so the diff must describe it.
    expect(result.diff.length).toBeGreaterThan(0);
  });

  it("reports a YAML syntax error without claiming a schema problem", async () => {
    const dir = await workspace();
    const result = await preflightManifest("version: 1\n  bad: [unclosed\n", dir);
    expect(result.valid).toBe(false);
    expect(result.diagnostics[0].message).toMatch(/YAML syntax/);
  });

  it("reports schema violations with their field path", async () => {
    const dir = await workspace();
    // A stage without an id cannot be addressed by state, retry, or approval,
    // so the schema rejects it outright.
    const result = await preflightManifest("version: 1\nproject:\n  id: ok\nworkflow:\n  ir_version: 2\n  stages:\n    - owner: architect\n", dir);
    expect(result.valid).toBe(false);
    expect(result.diagnostics.some((item) => item.severity === "error")).toBe(true);
    expect(result.diagnostics[0].path).toBeTruthy();
  });

  it("surfaces semantic problems as errors rather than silently accepting them", async () => {
    const dir = await workspace();
    // Consumes an artifact nothing produces.
    const broken = `version: 1
project:
  id: studio-fixture
workflow:
  ir_version: 2
  stages:
    - id: publish
      owner: architect
      inputs:
        - reports/never-produced.md
      outputs:
        - build/out.pdf
`;
    const result = await preflightManifest(broken, dir);
    expect(result.diagnostics.length).toBeGreaterThan(0);
  });
});

describe("studio save", () => {
  it("refuses to write without explicit confirmation", async () => {
    const dir = await workspace();
    await expect(saveManifest(VALID, { confirmed: false }, dir)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("refuses to write an invalid manifest", async () => {
    const dir = await workspace();
    await expect(saveManifest("version: 1\nproject:\n  id: ok\nworkflow:\n  ir_version: 2\n  stages:\n    - owner: architect\n", { confirmed: true }, dir)).rejects.toMatchObject({ statusCode: 422 });
    // The file on disk is untouched.
    expect(await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf8")).toBe(VALID);
  });

  it("writes the normalized document the operator previewed", async () => {
    const dir = await workspace();
    const updated = VALID.replace("reports/analysis.md", "reports/renamed.md");
    const preflight = await preflightManifest(updated, dir);
    await saveManifest(updated, { confirmed: true }, dir);
    expect(await fs.readFile(path.join(dir, "malaclaw.yaml"), "utf8")).toBe(preflight.normalized);
  });

  it("requires a migrate/reopen/reset choice when a durable run exists", async () => {
    const dir = await workspace();
    await fs.mkdir(path.join(dir, ".malaclaw", "flow"), { recursive: true });
    await fs.writeFile(path.join(dir, ".malaclaw", "flow", "state.json"), JSON.stringify({
      version: 1, status: "running", workflowHash: "abc", updatedAt: new Date().toISOString(),
      units: {}, pendingApprovals: [], telemetry: { recordedTokens: 0, activeMs: 0 },
    }), "utf8");

    const preflight = await preflightManifest(VALID, dir);
    expect(preflight.activeState).toMatchObject({ status: "running", requiresChoice: true });
    await expect(saveManifest(VALID, { confirmed: true }, dir)).rejects.toMatchObject({ statusCode: 409 });
    await expect(saveManifest(VALID, { confirmed: true, strategy: "reopen" }, dir)).resolves.toMatchObject({ strategy: "reopen" });
  });
});

describe("module palette", () => {
  it("offers snippets that parse as part of a workflow", () => {
    const palette = modulePalette();
    expect(palette.length).toBeGreaterThan(0);
    for (const entry of palette) {
      expect(entry.snippet).toHaveProperty("id");
      expect(entry.label.length).toBeGreaterThan(0);
    }
    // A bounded loop must never be offered without an exhaustion policy.
    const loop = palette.find((entry) => entry.id === "loop");
    expect(loop?.snippet).toMatchObject({ max_rounds: expect.any(Number), on_exhaustion: expect.any(String) });
  });
});
