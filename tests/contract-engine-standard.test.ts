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

/** A measurement that reads the repaired file and reports coverage from it, so
 * the value genuinely depends on the mutation having happened. */
function measurement(rowValidity = 1) {
  return {
    id: "measure", owner: "ci", kind: "measurement", runtime: "script",
    reads: ["src/**"], writes_observations: ["coverage", "row_validity"],
    outputs: ["reports/m.json"],
    command: { cmd: "node", args: ["-e",
      `const fs=require("fs");` +
      `const done=fs.readFileSync("src/a.ts","utf-8").includes("repaired");` +
      `fs.mkdirSync("reports",{recursive:true});` +
      `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
      `{metric:"coverage",scope_key:"",status:"measured",value:done?0.95:0.4,` +
      `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"},` +
      `{metric:"row_validity",scope_key:"",status:"measured",value:${rowValidity},` +
      `evaluator:"r",evaluator_digest:"${"c".repeat(64)}",input_digest:"${"d".repeat(64)}",measurement_kind:"script"}]}))`] },
  };
}

/** The repair is declared FIRST and names its measurement in evaluate_with, so
 * the measurement runs after the mutation rather than before it. */
function workflow(over: Record<string, unknown> = {}, rowValidity = 1) {
  return WorkflowDef.parse({
    ir_version: 2,
    stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
        evaluate_with: ["measure"],
        acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                       target: 0.9, tolerance: 0.000001, direction: "maximize" }],
        must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                          target: 1, tolerance: 0, direction: "maximize" }],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] },
        ...over },
      measurement(rowValidity),
    ],
  });
}

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-cycle-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf-8");
  return dir;
}
const run = (dir: string, wf = workflow()) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});

describe("engine contract cycle", () => {
  it("runs the declared measurement AFTER the mutation and accepts on its value", async () => {
    const dir = await workspace();
    await run(dir);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.executionOutcome).toBe("completed");
    expect(state?.units.repair.contractOutcome).toBe("accepted");
    // The measurement read the repaired file, so 0.95 could only come from a
    // measurement that ran after the mutation.
    expect(state?.units.measure.observedValues?.["coverage "]).toBeCloseTo(0.95, 6);
  });

  it("binds the measurement to the attempt it ran for", async () => {
    const dir = await workspace();
    await run(dir);
    const state = await loadFlowState(dir);
    expect(state?.units.measure.measuredForInvocation).toBe(state?.units.repair.invocationId);
  });

  it("marks a unit with no objective as not_applicable rather than succeeded", async () => {
    const dir = await workspace();
    const plain = WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "plain", owner: "x", runtime: "script", outputs: ["out.md"],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('out.md','x')"] } }],
    });
    await runFlow({ workflow: plain, workspaceDir: dir, runtime: new ScriptRuntime() });
    const state = await loadFlowState(dir);
    // not_applicable is deliberately NOT success: this unit had nothing to be
    // judged on, and reporting an objective it never had is the collapse.
    expect(state?.units.plain.contractOutcome).toBe("not_applicable");
    expect(state?.units.plain.executionOutcome).toBe("completed");
  });

  it("refuses to succeed a judged unit that declares no measurement", async () => {
    // A unit with an objective and no way to observe it cannot know whether it
    // worked, and reporting that as met is the failure this design removes.
    const dir = await workspace();
    await run(dir, workflow({ evaluate_with: [] }));
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("measurement_failed");
    expect(state?.units.repair.status).not.toBe("succeeded");
  });

  it("does not report succeeded for an outcome that is merely non-blocking", async () => {
    // unmet, improved, pending_verification, measurement_failed,
    // strategy_exhausted, unreachable and repeated_strategy all used to fall
    // through to succeeded because only blocking outcomes were handled.
    const dir = await workspace();
    const noop = workflow({
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','untouched')"] },
    });
    await run(dir, noop);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).not.toBe("accepted");
    expect(state?.units.repair.status).not.toBe("succeeded");
  });

  it("blocks the workspace when a protected metric falls", async () => {
    const dir = await workspace();
    await run(dir, workflow({}, 0.7));
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toMatch(/regress/);
    expect((state?.blocks ?? []).filter((b) => !b.cleared_at)).toHaveLength(1);
  });

  it("records the measured values on a block rather than zeros", async () => {
    const dir = await workspace();
    await run(dir, workflow({}, 0.7));
    const block = (await loadFlowState(dir))!.blocks!.find((candidate) => !candidate.cleared_at)!;
    // Telling an operator everything regressed from nothing is not a diagnosis.
    expect(block.after["row_validity "]).toBeCloseTo(0.7, 6);
  });

  it("names a corrective capability the domain declared", async () => {
    const dir = await workspace();
    await run(dir, workflow({ corrective_capability: "restore_rows" }, 0.7));
    const block = (await loadFlowState(dir))!.blocks!.find((candidate) => !candidate.cleared_at)!;
    expect(block.corrective_capability).toBe("restore_rows");
  });
});

describe("verification criteria in the live path", () => {
  it("issues a post-effect request for a verification criterion", async () => {
    const dir = await workspace();
    await run(dir, workflow({
      acceptance: [
        { kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
          target: 0.9, tolerance: 0.000001, direction: "maximize" },
        { kind: "verification", verification_id: "figure_references", scope_key: "" },
      ],
    }));
    const requests = (await loadFlowState(dir))!.units.repair.verificationRequests ?? {};
    const request = requests["verification:figure_references:"];
    // Issued at all — previously every verification criterion resolved to
    // measurement_failed because nothing ever asked for one.
    expect(request).toBeTruthy();
    expect(request.request_id).toBeTruthy();
    expect(request.unit_key).toBe("repair");
  });

  it("does not accept a verification criterion nobody answered", async () => {
    const dir = await workspace();
    await run(dir, workflow({
      acceptance: [{ kind: "verification", verification_id: "figure_references", scope_key: "" }],
    }));
    // A request with no result is unknown, not a pass.
    expect((await loadFlowState(dir))!.units.repair.contractOutcome).toBe("measurement_failed");
  });
});
