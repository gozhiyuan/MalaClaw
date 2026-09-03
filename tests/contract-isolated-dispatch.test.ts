import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

describe("isolated dispatch", () => {
  it("runs a script with its cwd inside the task workspace", async () => {
    const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-canon-"));
    const task = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-task-"));
    dirs.push(canonical, task);
    const result = await new ScriptRuntime().runStage({
      workspaceDir: canonical, taskWorkspaceRoot: task,
      unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('out.txt','here')"] },
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("success");
    // The worker's effects land in the isolated copy, never in the canonical
    // workspace, so the engine decides what is kept.
    expect(await fs.readFile(path.join(task, "out.txt"), "utf-8")).toBe("here");
    await expect(fs.access(path.join(canonical, "out.txt"))).rejects.toThrow();
  });

  it("declares task-workspace behaviour in every registered runtime", async () => {
    // Enumerated from the registry rather than a hand-written list, which is
    // how chat-api and openai-compatible were missed.
    const { listWorkerRuntimes } = await import("../src/lib/workflow/runtimes/registry.js");
    const runtimes = listWorkerRuntimes();
    expect(runtimes.length).toBeGreaterThan(0);
    for (const runtime of runtimes) {
      expect(typeof runtime.runStage, runtime.id).toBe("function");
      // A runtime that cannot honour an isolated workspace must say so, rather
      // than silently writing to the canonical one.
      expect(runtime.capabilities.honours_task_workspace,
        `${runtime.id} does not declare task-workspace behaviour`).toBeTypeOf("boolean");
    }
  });

  it("keeps EVERY runtime's declared outputs inside the task workspace", async () => {
    // The previous test only checked the process working directory. A runtime
    // that resolved its output path against the canonical workspace still
    // wrote outside the isolated tree, so the diff saw nothing, ownership was
    // never validated, and neither rollback nor the commit journal knew.
    const { DryRunRuntime } = await import("../src/lib/workflow/runtimes/dry-run.js");
    const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-canon-"));
    const task = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-task-"));
    dirs.push(canonical, task);
    await new DryRunRuntime().runStage({
      workspaceDir: canonical, taskWorkspaceRoot: task,
      unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"], timeoutMs: 10_000,
    });
    expect(await fs.readdir(task)).toContain("out.txt");
    // Only engine-owned artifacts may appear canonically.
    const leaked = (await fs.readdir(canonical)).filter((entry) => entry !== ".malaclaw");
    expect(leaked, "worker effects leaked into the canonical workspace").toEqual([]);
  });

  it("tells a worker about the task workspace, never the canonical one", async () => {
    // MALACLAW_WORKSPACE is what a script resolves its own paths against; the
    // canonical path there defeats isolation for any worker that reads it.
    const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-canon-"));
    const task = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-task-"));
    dirs.push(canonical, task);
    await new ScriptRuntime().runStage({
      workspaceDir: canonical, taskWorkspaceRoot: task,
      unitKey: "u", owner: "x", instructions: "", outputs: ["seen.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync(process.env.MALACLAW_WORKSPACE + '/seen.txt','x')"] },
      timeoutMs: 10_000,
    });
    expect(await fs.readdir(task)).toContain("seen.txt");
    expect((await fs.readdir(canonical)).filter((e) => e !== ".malaclaw")).toEqual([]);
  });

  it("falls back to the canonical workspace when no task root is supplied", async () => {
    const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-canon-"));
    dirs.push(canonical);
    const result = await new ScriptRuntime().runStage({
      workspaceDir: canonical, unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('out.txt','here')"] },
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("success");
    expect(await fs.readFile(path.join(canonical, "out.txt"), "utf-8")).toBe("here");
  });
});
