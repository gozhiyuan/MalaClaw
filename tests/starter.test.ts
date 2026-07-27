import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadAllPacks, loadAllSkills, loadAllStarters, loadAllTeams, loadDemoProjectIndex, loadManifest } from "../src/lib/loader.js";
import { resolveDemoProjectCardPath } from "../src/lib/paths.js";
import { starterInit } from "../src/commands/starter.js";

let tmpDir: string | null = null;

afterEach(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

describe("starters", () => {
  it("loads legacy provisioning starter definitions", async () => {
    const starters = await loadAllStarters();
    expect(starters.length).toBeGreaterThanOrEqual(37);
    expect(starters.some((starter) => starter.id === "content-factory")).toBe(true);
    expect(starters.some((starter) => starter.id === "default-managed")).toBe(true);
  });

  it("loads the legacy demo project catalog", async () => {
    const index = await loadDemoProjectIndex();
    expect(index.demos.length).toBeGreaterThanOrEqual(37);
    expect(index.demos.some((demo) => demo.id === "default-managed")).toBe(true);
    expect(index.demos.every((demo) => !path.isAbsolute(demo.card_path))).toBe(true);
  });

  it("keeps every legacy card, starter, pack, and project skill cross-linked", async () => {
    const [starters, index, packs, skills, teams] = await Promise.all([
      loadAllStarters(), loadDemoProjectIndex(), loadAllPacks(), loadAllSkills(), loadAllTeams(),
    ]);
    const startersById = new Map(starters.map((starter) => [starter.id, starter]));
    const packIds = new Set(packs.map((pack) => pack.id));
    const skillIds = new Set(skills.map((skill) => skill.id));
    const teamIds = new Set(teams.map((team) => team.id));

    expect(index.demos).toHaveLength(starters.length);
    for (const demo of index.demos) {
      const starter = startersById.get(demo.starter);
      expect(starter, `missing starter for ${demo.id}`).toBeDefined();
      expect(starter?.id).toBe(demo.id);
      expect(starter?.entry_team).toBe(demo.entry_team);
      expect(starter?.packs).toEqual(demo.packs);
      expect(starter?.project_skills).toEqual(demo.project_skills);
      expect((await fs.stat(resolveDemoProjectCardPath(demo.card_path))).isFile()).toBe(true);
      expect(teamIds.has(starter!.entry_team), `missing entry team ${starter!.entry_team}`).toBe(true);
      for (const pack of starter?.packs ?? []) expect(packIds.has(pack), `missing pack ${pack}`).toBe(true);
      for (const skill of starter?.project_skills ?? []) expect(skillIds.has(skill), `missing project skill ${skill}`).toBe(true);
    }
  });

  it("initializes a project from a starter", async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocs-starter-"));
    const targetDir = path.join(tmpDir, "demo-project");

    await starterInit("content-factory", targetDir);

    const manifest = await loadManifest(targetDir);
    expect(manifest.project?.starter).toBe("content-factory");
    expect(manifest.project?.entry_team).toBe("content-factory");
    expect(manifest.skills.some((skill) => skill.id === "malaclaw-cook")).toBe(true);
    expect(
      manifest.skills.find((skill) => skill.id === "malaclaw-cook")?.targets?.teams,
    ).toContain("content-factory");

    await expect(fs.access(path.join(targetDir, "STARTER.md"))).resolves.not.toThrow();
    await expect(fs.access(path.join(targetDir, "DEMO_PROJECT.md"))).resolves.not.toThrow();
  });
});
