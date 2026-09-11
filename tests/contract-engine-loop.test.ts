import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-loop-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "0\n", "utf-8");
  return dir;
}

const run = (dir: string, wf: WorkflowDef) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});

async function events(dir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "flow", "events.jsonl"), "utf-8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const D = "a".repeat(64);

/** Counts its own runs in the workspace and reports coverage that climbs with
 * each one, so a loop's rounds are observable from the value alone. */
function climbingMeasurement(step = 0.3) {
  return {
    id: "measure", owner: "ci", kind: "measurement", runtime: "script",
    reads: ["src/**"], writes_observations: ["coverage"], outputs: ["reports/m.json"],
    command: { cmd: "node", args: ["-e",
      `const fs=require("fs");` +
      `const rounds=Number(fs.readFileSync("src/a.ts","utf-8").trim());` +
      `fs.mkdirSync("reports",{recursive:true});` +
      `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
      `{metric:"coverage",scope_key:"",status:"measured",value:Math.min(1,rounds*${step}),` +
      `evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] },
  };
}

/** Each round advances the counter the measurement reads. */
const advancing = {
  id: "revise", owner: "eng", kind: "mutation", runtime: "script",
  reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
  command: { cmd: "node", args: ["-e",
    `const fs=require("fs");fs.writeFileSync("src/a.ts",String(Number(fs.readFileSync("src/a.ts","utf-8").trim())+1))`] },
};

describe("loop stages", () => {
  it("stops on a condition read from the ingested observation store", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { type: "loop", id: "improve", max_rounds: 8, stop_when: "coverage >= 0.9",
        stages: [advancing, climbingMeasurement()] },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    // Nothing here writes reports/metrics.json. Before the stop condition
    // could read the engine-owned store, this loop ran to its round cap with
    // the kernel holding the very number the condition asks about.
    await expect(fs.stat(path.join(dir, "reports", "metrics.json"))).rejects.toThrow();
    const met = (await events(dir)).find((e) => e.type === "stop_condition_met");
    expect(met).toBeTruthy();
    expect(Number(met!.current)).toBeGreaterThanOrEqual(0.9);
    // Stopped when the objective was met, not at the cap.
    expect(state?.units.improve.rounds ?? 0).toBeLessThan(8);
  });

  it("fails the loop when the condition is unmet and on_exhaustion is fail", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { type: "loop", id: "improve", max_rounds: 2, stop_when: "coverage >= 0.9",
        on_exhaustion: "fail",
        // Never climbs past 0.2, so the cap is reached with the gate shut.
        stages: [advancing, climbingMeasurement(0.1)] },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state?.units.improve.status).toBe("failed");
    const exhausted = (await events(dir)).find((e) => e.type === "revision_rounds_exhausted");
    expect(exhausted?.on_exhaustion).toBe("fail");
  });

  it("blocks mid-loop on a regression rather than starting another round", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { type: "loop", id: "improve", max_rounds: 5, stop_when: "coverage >= 0.9", stages: [
        { ...advancing, id: "revise", evaluate_with: ["measure"],
          acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                         target: 0.9, tolerance: 1e-6, direction: "maximize" }],
          must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                            target: 1, tolerance: 0, direction: "maximize" }],
          corrective_capability: "restore_rows" },
        { id: "measure", owner: "ci", kind: "measurement", runtime: "script",
          reads: ["src/**"], writes_observations: ["coverage", "row_validity"], outputs: ["reports/m.json"],
          command: { cmd: "node", args: ["-e",
            `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
            `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
            `{metric:"coverage",scope_key:"",status:"measured",value:0.5,` +
            `evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"},` +
            `{metric:"row_validity",scope_key:"",status:"measured",value:0.5,` +
            `evaluator:"r",evaluator_digest:"${"c".repeat(64)}",input_digest:"${"d".repeat(64)}",measurement_kind:"script"}]}))`] } },
      ] },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    // A protected metric fell. Another round would build on a state nobody
    // decided to keep.
    // Loop children are keyed `<loop>-r<round>-<child>`.
    expect(state?.units["improve-r1-revise"]?.contractOutcome).toBe("regressed");
    expect(state?.blocks.length).toBeGreaterThan(0);
    expect(state?.blocks[0]?.corrective_capability).toBe("restore_rows");
    expect(state?.units.improve.rounds ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("a deferred round waits instead of spending another one", () => {
  it("pauses the loop when a child's contract is pending verification", async () => {
    const dir = await workspace();
    const { saveFlowState, FlowState } = await import("../src/lib/workflow/state.js");
    const { appendVerification } = await import("../src/lib/workflow/verifications.js");
    const { workflowHash } = await import("../src/lib/workflow/hash.js");
    const digest = "f".repeat(64);
    const wf = WorkflowDef.parse({ ir_version: 2, verifiers: ["figure_references"], stages: [
      { type: "loop", id: "improve", max_rounds: 3, stop_when: "coverage >= 0.9", stages: [
        { ...advancing, id: "revise",
          acceptance: [{ kind: "verification", verification_id: "figure_references", scope_key: "" }] },
        climbingMeasurement(),
      ] },
    ] });
    // Round 1's child already ran, committed, and is waiting on a verifier
    // that has answered "deferred" — the result exists and says "not yet".
    const state = FlowState.parse({
      version: 1, irVersion: 2, workflowHash: workflowHash(wf), status: "paused_blocker",
      updatedAt: new Date().toISOString(),
      units: {
        improve: { status: "pending", attempts: 0, rounds: 0, approvalGranted: false, budgetApproved: false,
          objectiveProgress: {}, observedUnavailable: [], observedPending: [], committedEffects: [] },
        "improve-r1-revise": { status: "pending", attempts: 1, rounds: 0, approvalGranted: false,
          budgetApproved: false, objectiveProgress: {}, observedUnavailable: [], observedPending: [],
          committedEffects: ["src/a.ts"], invocationId: "inv-loop", awaitingVerification: true,
          verificationRequests: { "verification:figure_references:": {
            request_id: "req-loop", verification_id: "figure_references", scope_key: "",
            input_digest: digest, verifier_digest: digest, unit_key: "improve-r1-revise",
            invocation_id: "inv-loop", issued_at: new Date().toISOString() } } },
      },
      foreachItems: {}, phases: {},
    });
    await saveFlowState(dir, state);
    await appendVerification(dir, wf.observation_store, {
      verification_id: "figure_references", scope_key: "", request_id: "req-loop", status: "deferred",
      input_digest: digest, verifier_digest: digest, sequence: 1, recorded_at: new Date().toISOString(),
    });

    await run(dir, wf);
    const after = await loadFlowState(dir);
    // The round is not finished, so the loop must not start another one on
    // top of it.
    expect(after?.units.improve.rounds).toBe(0);
    expect(after?.units["improve-r2-revise"]).toBeUndefined();
    expect((await events(dir)).some((e) => e.type === "unit_pending_verification")).toBe(true);
  });
});
