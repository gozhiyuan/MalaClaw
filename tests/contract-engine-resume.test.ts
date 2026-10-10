import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { registerWorkerRuntime } from "../src/lib/workflow/runtimes/registry.js";
import type { StageRunRequest, StageRunResult } from "../src/lib/workflow/runtimes/base.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const D = "a".repeat(64);

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-resume-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf-8");
  return dir;
}

function workflow(runtime: string): WorkflowDef {
  return WorkflowDef.parse({ ir_version: 2, stages: [
    { id: "repair", owner: "eng", kind: "mutation", runtime, reads: ["src/**"],
      writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
      acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                     target: 0.9, tolerance: 1e-6, direction: "maximize" }],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
    { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
      writes_observations: ["coverage"], outputs: ["reports/m.json"],
      command: { cmd: "node", args: ["-e",
        `const fs=require("fs");` +
        `const done=fs.readFileSync("src/a.ts","utf-8").includes("repaired");` +
        `fs.mkdirSync("reports",{recursive:true});` +
        `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
        `{metric:"coverage",scope_key:"",status:"measured",value:done?0.95:0.4,` +
        `evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
  ] });
}

/** A provider that is out of quota until the operator tops it up, counting the
 * calls it actually served. */
function quotaRuntime(id: string): { calls: () => number; open: () => void } {
  const script = new ScriptRuntime();
  let served = 0;
  let exhausted = true;
  registerWorkerRuntime({
    id, capabilities: script.capabilities, checkAvailable: () => script.checkAvailable(),
    async runStage(req: StageRunRequest): Promise<StageRunResult> {
      if (exhausted) return { outcome: "quota_exhausted", producedFiles: [], message: "out of quota" };
      served += 1;
      return script.runStage(req);
    },
  });
  return { calls: () => served, open: () => { exhausted = false; } };
}

describe("a paused attempt resumes", () => {
  it("runs the worker on the next run once quota returns", async () => {
    const dir = await workspace();
    const provider = quotaRuntime("test-resume-quota");
    const wf = workflow("test-resume-quota");

    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    const paused = await loadFlowState(dir);
    expect(paused?.status).toBe("paused_blocker");
    expect(paused?.units.repair.attempts).toBe(0);
    expect(provider.calls()).toBe(0);

    // The operator tops up the quota and resumes. The attempt was paused, not
    // spent: the worker must actually run this time. It used to be refused as
    // `requires_reconciliation`, because the resume allocated a fresh
    // invocation while the idempotency claim was still held by the paused one.
    provider.open();
    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    const resumed = await loadFlowState(dir);
    expect(provider.calls()).toBe(1);
    expect(resumed?.units.repair.contractOutcome).toBe("accepted");
    expect(resumed?.units.repair.status).toBe("succeeded");
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf-8")).toBe("repaired");
  });
});

describe("recovery runs on the live path, not only in helpers", () => {
  it("records the paused attempt in a persisted checkpoint", async () => {
    const dir = await workspace();
    quotaRuntime("test-resume-checkpoint");
    await runFlow({ workflow: workflow("test-resume-checkpoint"), workspaceDir: dir, runtime: new ScriptRuntime() })
      .catch(() => {});
    const { readCheckpointIndex } = await import("../src/lib/workflow/checkpoint-index.js");
    const index = await readCheckpointIndex(dir);
    // Built only in memory, the index could describe a fork but could tell a
    // resume nothing.
    expect(index).not.toBeNull();
    expect(index!.invocation_id).toBeTruthy();
    const interrupted = index!.interrupted.find((entry) => entry.unitKey === "repair");
    expect(interrupted?.invocation_id).toBe((await loadFlowState(dir))!.units.repair.invocationId);
    expect(interrupted?.input_digest).toBe((await loadFlowState(dir))!.units.repair.inputDigest);
  });

  it("finishes through runFlow an attempt whose effects already landed, without repeating it", async () => {
    const dir = await workspace();
    const script = new ScriptRuntime();
    let calls = 0;
    registerWorkerRuntime({
      id: "test-crash-count", capabilities: script.capabilities,
      checkAvailable: () => script.checkAvailable(),
      async runStage(req: StageRunRequest): Promise<StageRunResult> {
        calls += 1;
        return script.runStage(req);
      },
    });
    const wf = workflow("test-crash-count");
    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    expect(calls).toBe(1);

    // A crash after the effects were applied and before the attempt completed:
    // the journal is exactly what the next process wakes up to.
    const journalPath = path.join(dir, ".malaclaw", "attempts", "repair.ndjson");
    const entries = (await fs.readFile(journalPath, "utf-8")).split("\n").filter(Boolean);
    const throughApplied = entries
      .slice(0, entries.findIndex((line) => JSON.parse(line).to === "applied") + 1)
      // Written by the process that died, which is what makes it a wreck to
      // reconcile rather than this run's own history.
      .map((line) => JSON.stringify({ ...JSON.parse(line), runner_id: "crashed-process" }));
    await fs.writeFile(journalPath, `${throughApplied.join("\n")}\n`, "utf-8");
    const state = await loadFlowState(dir);
    state!.units.repair.status = "pending";
    state!.units.repair.attempts = 0;
    state!.units.repair.rounds = 0;
    state!.status = "idle";
    const { saveFlowState } = await import("../src/lib/workflow/state.js");
    await saveFlowState(dir, state!);

    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    const after = await loadFlowState(dir);
    // No second call: the effects of that invocation are on disk and replaying
    // would apply them twice.
    expect(calls).toBe(1);
    // `applied` means validated and committed, so those effects are known, not
    // uncertain. The interrupted attempt is judged on them and completed
    // rather than blocked: an operator had nothing left to decide.
    expect(after?.units.repair.contractOutcome).toBe("accepted");
    expect(after?.units.repair.status).toBe("succeeded");
    expect(after?.blocks).toEqual([]);
    const settled = (await fs.readFile(journalPath, "utf-8")).split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { to: string });
    expect(settled.at(-1)?.to).toBe("committed");
  });

  it("starts a new attempt when the interrupted one ran against different inputs", async () => {
    const dir = await workspace();
    const provider = quotaRuntime("test-resume-drift");
    const wf = workflow("test-resume-drift");
    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    const paused = await loadFlowState(dir);
    const pausedInvocation = paused!.units.repair.invocationId;

    // The inputs moved while the run was paused, so the interrupted attempt is
    // not the work about to be started.
    await fs.writeFile(path.join(dir, "src", "b.ts"), "export const b = 2;\n", "utf-8");
    provider.open();
    await runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    const resumed = await loadFlowState(dir);
    expect(provider.calls()).toBe(1);
    expect(resumed!.units.repair.invocationId).not.toBe(pausedInvocation);
    expect(resumed!.units.repair.contractOutcome).toBe("accepted");
  });
});
