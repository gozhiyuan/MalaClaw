import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkerEvent } from "../src/lib/workflow/runtimes/base.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-events-"));
  dirs.push(dir);
  return dir;
}

describe("worker events", () => {
  it("emits started and completed around a script run", async () => {
    const dir = await workspace();
    const events: WorkerEvent[] = [];
    await new ScriptRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('out.txt','x')"] },
      timeoutMs: 10_000, onEvent: (event) => events.push(event),
    });
    expect(events[0].type).toBe("started");
    expect(events[events.length - 1].type).toBe("completed");
  });

  it("reports artifact_changed for each declared output the run produced", async () => {
    const dir = await workspace();
    const events: WorkerEvent[] = [];
    await new ScriptRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('out.txt','x')"] },
      timeoutMs: 10_000, onEvent: (event) => events.push(event),
    });
    const changed = events.filter((event) => event.type === "artifact_changed");
    expect(changed.map((event) => (event as { path: string }).path)).toContain("out.txt");
    expect((changed[0] as { digest: string }).digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not announce a declared output the run never produced", async () => {
    // Announcing a promise as a fact would let a downstream unit read it.
    const dir = await workspace();
    const events: WorkerEvent[] = [];
    await new ScriptRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: ["made.txt", "never.txt"],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('made.txt','x')"] },
      timeoutMs: 10_000, onEvent: (event) => events.push(event),
    });
    const changed = events.filter((event) => event.type === "artifact_changed")
      .map((event) => (event as { path: string }).path);
    expect(changed).toEqual(["made.txt"]);
  });

  it("emits failed with a typed error rather than throwing", async () => {
    const dir = await workspace();
    const events: WorkerEvent[] = [];
    const result = await new ScriptRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: [],
      command: { cmd: "node", args: ["-e", "process.exit(3)"] },
      timeoutMs: 10_000, onEvent: (event) => events.push(event),
    });
    expect(result.outcome).not.toBe("success");
    expect(events.some((event) => event.type === "failed")).toBe(true);
  });

  it("runs unchanged when no callback is supplied", async () => {
    const dir = await workspace();
    const result = await new DryRunRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      timeoutMs: 10_000,
    });
    expect(result.outcome).toBe("success");
  });

  it("declares whether a runtime emits progress", () => {
    expect(new ScriptRuntime().capabilities.emits_progress).toBe(true);
  });
});

describe("every runtime reports its outcome", () => {
  it("emits started and a terminal event from a non-script runtime", async () => {
    // Only ScriptRuntime emitted before. A runtime that emits nothing can be
    // supervised by process liveness alone, which cannot renew a lease.
    const dir = await workspace();
    const events: WorkerEvent[] = [];
    await new DryRunRuntime().runStage({
      workspaceDir: dir, unitKey: "u", owner: "x", instructions: "", outputs: ["out.txt"],
      timeoutMs: 10_000, onEvent: (event) => events.push(event),
    });
    expect(events[0].type).toBe("started");
    expect(["completed", "failed", "interrupted"]).toContain(events[events.length - 1].type);
  });

  it("declares progress emission on every registered runtime", async () => {
    const { listWorkerRuntimes } = await import("../src/lib/workflow/runtimes/registry.js");
    for (const runtime of listWorkerRuntimes()) {
      expect(runtime.capabilities.emits_progress, runtime.id).toBe(true);
    }
  });
});

describe("a stopped worker is actually stopped", () => {
  it("does not resolve a timeout until the process has exited", async () => {
    const { runSubprocess } = await import("../src/lib/workflow/runtimes/subprocess.js");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const fsp = await import("node:fs/promises");
    const dir = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "malaclaw-kill-"));
    const marker = nodePath.join(dir, "still-running.txt");
    try {
      // Ignores SIGTERM and keeps writing. Resolving on the signal alone would
      // let the engine commit, release the lease and retry while this is still
      // holding the workspace.
      const script =
        `process.on("SIGTERM", () => {});` +
        `const fs = require("fs");` +
        `setInterval(() => fs.appendFileSync(${JSON.stringify(marker)}, "x"), 5);`;
      const result = await runSubprocess({
        bin: process.execPath, args: ["-e", script], cwd: dir,
        logPath: nodePath.join(dir, "log.txt"), timeoutMs: 300,
      });
      expect(result.timedOut).toBe(true);
      const sizeAtResolve = await fsp.stat(marker).then((s) => s.size).catch(() => 0);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const sizeAfter = await fsp.stat(marker).then((s) => s.size).catch(() => 0);
      // The process is gone by the time the promise settles, so nothing more
      // is written after the engine regains control.
      expect(sizeAfter).toBe(sizeAtResolve);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
