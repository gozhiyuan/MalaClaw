import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { registerWorkerRuntime } from "../src/lib/workflow/runtimes/registry.js";
import { appendTransition, claimIdempotencyKey, idempotencyKey, reconcile } from "../src/lib/workflow/attempts.js";
import { acquireLease } from "../src/lib/workflow/leases.js";
import { PinMismatchError } from "../src/lib/workflow/pinning.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const D = "a".repeat(64);

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-recovery-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf-8");
  return dir;
}

function contractWorkflow(over: Record<string, unknown> = {}): WorkflowDef {
  return WorkflowDef.parse({ ir_version: 2, stages: [
    { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
      writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
      acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                     target: 0.9, tolerance: 1e-6, direction: "maximize" }],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] },
      ...over },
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

const run = (dir: string, wf: WorkflowDef, opts: Record<string, unknown> = {}) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime(), ...opts }).catch(() => {});

async function journal(dir: string, unitKey: string): Promise<string[]> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "attempts", `${unitKey}.ndjson`), "utf-8")
    .catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line).to);
}

describe("interruption and recovery", () => {
  it("pauses on quota exhaustion without consuming a strategy attempt", async () => {
    const dir = await workspace();
    const script = new ScriptRuntime();
    registerWorkerRuntime({
      id: "test-quota-only", capabilities: script.capabilities,
      checkAvailable: () => script.checkAvailable(),
      async runStage() {
        return { outcome: "quota_exhausted", producedFiles: [], message: "out of quota" };
      },
    });
    const wf = contractWorkflow({ runtime: "test-quota-only" });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    const repair = state!.units.repair;
    // An infrastructure interruption is not a strategy that was tried: the
    // attempt is given back, and no fingerprint is recorded against the
    // objective.
    expect(repair.status).toBe("pending");
    expect(repair.attempts).toBe(0);
    expect(Object.keys(repair.objectiveProgress)).toEqual([]);
    // And it settled the transaction rather than leaking it.
    expect(await journal(dir, "repair")).toContain("interrupted");
    expect(await fs.readdir(path.join(dir, ".malaclaw", "leases")).catch(() => []))
      .not.toContain("repair.json");
  });

  it("reports a crash after applied as uncertain rather than repeating the effects", async () => {
    const dir = await workspace();
    // A process that applied its effects and died before completing: the
    // journal is what the next process wakes up to.
    const base = { unit_key: "repair", idempotency_key: "k-crash", invocation_id: "inv-crash",
                   intended_effects: ["src/a.ts"] };
    await appendTransition(dir, { ...base, to: "prepared", at: new Date().toISOString(), applied_effects: [] });
    await appendTransition(dir, { ...base, to: "dispatched", at: new Date().toISOString(), applied_effects: [] });
    await appendTransition(dir, { ...base, to: "applied", at: new Date().toISOString(), applied_effects: ["src/a.ts"] });
    const { resumable, uncertain } = await reconcile(dir, "repair");
    expect(resumable).toEqual([]);
    expect(uncertain.map((entry) => entry.invocation_id)).toEqual(["inv-crash"]);
    // The claim is still held, so a replay under the same identity is refused
    // rather than paying twice.
    expect(await claimIdempotencyKey(dir, "k-crash", "inv-crash")).toBe("claimed");
    expect(await claimIdempotencyKey(dir, "k-crash", "inv-other")).toBe("already_claimed");
  });

  it("resumes cleanly after a crash before anything was applied", async () => {
    const dir = await workspace();
    const base = { unit_key: "repair", idempotency_key: "k-early", invocation_id: "inv-early",
                   intended_effects: ["src/a.ts"] };
    await appendTransition(dir, { ...base, to: "prepared", at: new Date().toISOString(), applied_effects: [] });
    const { resumable, uncertain } = await reconcile(dir, "repair");
    expect(uncertain).toEqual([]);
    expect(resumable.map((entry) => entry.to)).toEqual(["prepared"]);
    // Nothing landed, so the unit runs normally and reaches its objective.
    await run(dir, contractWorkflow());
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("accepted");
  });

  it("refuses to start under a lease another owner still holds", async () => {
    const dir = await workspace();
    const wf = contractWorkflow();
    // A worker that has not yet released its lease — a crash whose lease has
    // not expired. Continuing would let two writers commit over each other.
    const held = await acquireLease(dir, "repair", "someone-else@1", 900_000, Date.now());
    expect(held.status).toBe("acquired");
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("requires_reconciliation");
    expect(state?.units.repair.lastError).toMatch(/leased by another worker/);
  });

  it("refuses to reuse a claim under a different invocation", async () => {
    const dir = await workspace();
    const key = idempotencyKey("repair", "objective", "mutation#1", "snap");
    expect(await claimIdempotencyKey(dir, key, "inv-1")).toBe("claimed");
    // Same work, different process: the second must not repeat paid effects.
    expect(await claimIdempotencyKey(dir, key, "inv-2")).toBe("already_claimed");
    // The same process resuming its own attempt is not a repeat.
    expect(await claimIdempotencyKey(dir, key, "inv-1")).toBe("claimed");
  });

  it("refuses to resume under a changed pin", async () => {
    const dir = await workspace();
    await run(dir, contractWorkflow());
    const before = await loadFlowState(dir);
    expect(before?.runPin).toBeTruthy();
    // Same manifest, different evaluator configuration. Resuming would compare
    // observations taken under two definitions as one measurement series.
    const drifted = WorkflowDef.parse({ ...contractWorkflow(), verifiers: ["figure_references"] });
    const state = await loadFlowState(dir);
    state!.units.repair.status = "pending";
    state!.workflowHash = (await import("../src/lib/workflow/hash.js")).workflowHash(drifted);
    state!.status = "idle";
    await saveFlowState(dir, state!);
    await expect(runFlow({ workflow: drifted, workspaceDir: dir, runtime: new ScriptRuntime() }))
      .rejects.toThrow(PinMismatchError);
    await expect(runFlow({ workflow: drifted, workspaceDir: dir, runtime: new ScriptRuntime() }))
      .rejects.toThrow(/evaluator_configuration/);
  });
});
