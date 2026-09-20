import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, destroyTaskWorkspace, injectProducerReceipts } from "../src/lib/workflow/task-workspace.js";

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

  it("injects immutable producer receipts without exposing flow state", async () => {
    const dir = await canonical({
      "src/a.ts": "one",
      ".malaclaw/flow/state.json": '{"units":{"review":{}}}',
      ".malaclaw/flow/artifacts/review.json": JSON.stringify({
        version: 2, producer_reads: ["src/**"], outputs: [{ path: "src/a.ts" }],
      }),
      ".malaclaw/flow/artifacts/unrelated.json": JSON.stringify({
        version: 2, producer_reads: ["reports/**"], outputs: [{ path: "reports/other.json" }],
      }),
    });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    await injectProducerReceipts(dir, ws);
    expect(JSON.parse(await fs.readFile(path.join(ws.root, ".malaclaw/flow/artifacts/review.json"), "utf-8")))
      .toMatchObject({ outputs: [{ path: "src/a.ts" }] });
    expect(ws.baseline.get(".malaclaw/flow/artifacts/review.json")).toMatch(/^[0-9a-f]{64}$/);
    await expect(fs.access(path.join(ws.root, ".malaclaw/flow/artifacts/unrelated.json"))).rejects.toThrow();
    await expect(fs.access(path.join(ws.root, ".malaclaw/flow/state.json"))).rejects.toThrow();
  });

  it("records the canonical digest of what it materialized", async () => {
    const dir = await canonical({ "src/a.ts": "one", "src/b.ts": "two" });
    const ws = await createTaskWorkspace(dir, unit, { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect([...ws.baseline.keys()].sort()).toEqual(["src/a.ts", "src/b.ts"]);
    expect(ws.baseline.get("src/a.ts")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records shared measurement entries at materialization for strict carry-through", async () => {
    const entry = { metric: "prior_metric", scope_key: "", status: "measured", value: 1 };
    const dir = await canonical({ "reports/measurements.json": JSON.stringify({ version: 1, measurements: [entry] }) });
    const ws = await createTaskWorkspace(dir, { ...unit, reads: ["reports/measurements.json"] },
      { invocationId: "i1", snapshotId: "s1" });
    dirs.push(ws.root);
    expect(ws.baselineMeasurementEntries.get("prior_metric ")).toMatch(/^[0-9a-f]{64}$/);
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

describe("symlinked reads", () => {
  it("does not materialize a link whose target is outside the workspace", async () => {
    const canonicalDir = await canonical({ "src/a.ts": "inside\n" });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-outside-"));
    dirs.push(outside);
    await fs.writeFile(path.join(outside, "secret.txt"), "SECRET", "utf-8");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(canonicalDir, "src", "leak.ts"));

    const ws = await createTaskWorkspace(canonicalDir, {
      unitKey: "u", reads: ["src/**"], writes: [], owns: [], outputs: [],
    }, { invocationId: "inv", snapshotId: "snap" });
    try {
      // The declaration said src/**. Following the link would hand the worker
      // bytes from outside the workspace under a name that looks declared.
      await expect(fs.readFile(path.join(ws.root, "src", "leak.ts"), "utf-8")).rejects.toThrow();
      expect(await fs.readFile(path.join(ws.root, "src", "a.ts"), "utf-8")).toBe("inside\n");
      expect([...ws.baseline.keys()]).toEqual(["src/a.ts"]);
    } finally {
      await destroyTaskWorkspace(ws);
    }
  });

  it("materializes a link that stays inside the workspace", async () => {
    const canonicalDir = await canonical({ "src/a.ts": "inside\n" });
    await fs.symlink(path.join(canonicalDir, "src", "a.ts"), path.join(canonicalDir, "src", "alias.ts"));
    const ws = await createTaskWorkspace(canonicalDir, {
      unitKey: "u", reads: ["src/**"], writes: [], owns: [], outputs: [],
    }, { invocationId: "inv", snapshotId: "snap" });
    try {
      expect(await fs.readFile(path.join(ws.root, "src", "alias.ts"), "utf-8")).toBe("inside\n");
    } finally {
      await destroyTaskWorkspace(ws);
    }
  });
});
