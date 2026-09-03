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
