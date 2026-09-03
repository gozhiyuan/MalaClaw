import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, destroyTaskWorkspace } from "../src/lib/workflow/task-workspace.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function canonical(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-canon-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.join(dir, path.dirname(rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), body, "utf-8");
  }
  return dir;
}
const unit = { unitKey: "repair", reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"] };

describe("task workspace", () => {
  it("materializes only the declared reads", async () => {
    const dir = await canonical({ "src/a.ts": "one", "docs/secret.md": "hidden" });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect(await fs.readFile(path.join(ws.root, "src/a.ts"), "utf-8")).toBe("one");
    await expect(fs.access(path.join(ws.root, "docs/secret.md"))).rejects.toThrow();
  });

  it("makes an undeclared read impossible rather than detectable", async () => {
    // The worker cannot read what was never materialized, so enforcement does
    // not depend on observing its behavior.
    const dir = await canonical({ "src/a.ts": "one", "secrets/token": "abc" });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect(await fs.readdir(ws.root)).toEqual(["src"]);
  });

  it("never materializes engine state into the task workspace", async () => {
    const dir = await canonical({ "src/a.ts": "one", ".malaclaw/flow/state.json": "{}" });
    const ws = await createTaskWorkspace(dir, { ...unit, reads: ["src/**", ".malaclaw/**"] },
      { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    await expect(fs.access(path.join(ws.root, ".malaclaw"))).rejects.toThrow();
  });

  it("records the canonical digest of what it materialized", async () => {
    const dir = await canonical({ "src/a.ts": "one", "src/b.ts": "two" });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect([...ws.baseline.keys()].sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(ws.baseline.get("src/a.ts")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("materializes a declared read that does not yet exist as absent", async () => {
    const dir = await canonical({ "src/a.ts": "one" });
    const ws = await createTaskWorkspace(dir, { ...unit, reads: ["src/**", "src/new.ts"] },
      { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect([...ws.baseline.keys()]).not.toContain("src/new.ts");
    await expect(fs.access(path.join(ws.root, "src/new.ts"))).rejects.toThrow();
  });

  it("removes the task workspace on destroy", async () => {
    const dir = await canonical({ "src/a.ts": "one" });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    await destroyTaskWorkspace(ws);
    await expect(fs.access(ws.root)).rejects.toThrow();
  });
});
