import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");

async function skillNames(): Promise<string[]> {
  return (await fs.readdir(path.join(root, "skills"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe("published skill plugin manifests", () => {
  it("lists every shipped skill in the Claude plugin and no missing path", async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(root, ".claude-plugin", "plugin.json"), "utf8")) as { name: string; version: string; skills: string[] };
    expect(manifest.name).toBe("malaclaw-skills");
    expect(manifest.version).toBe("3.0.1");
    expect([...manifest.skills].sort()).toEqual((await skillNames()).map((name) => `skills/${name}`));
    await Promise.all(manifest.skills.map((skill) => fs.access(path.join(root, skill, "SKILL.md"))));
  });

  it("exposes the same skills through the Codex plugin", async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(root, ".codex-plugin", "plugin.json"), "utf8")) as { name: string; version: string; skills: string };
    expect(manifest).toMatchObject({ name: "malaclaw-skills", version: "3.0.1", skills: "./skills/" });
    expect(await skillNames()).toEqual(["design-validator", "design-workflow", "malaclaw-getting-started", "operate-flow", "research-team"]);
  });
});
