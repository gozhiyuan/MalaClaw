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

/** A domain-neutral fixture: a repair whose objective is test coverage. The
 * measurement writes observations the engine ingests, so the contract is
 * judged on a measured value rather than on a file having changed. */
function workflow(coverage: number, rowValidity = 1) {
  return WorkflowDef.parse({
    ir_version: 2,
    stages: [
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script",
        reads: ["src/**"], writes_observations: ["test_coverage", "row_validity"],
        outputs: ["reports/measurements.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
          `fs.writeFileSync("reports/measurements.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"test_coverage",scope_key:"",status:"measured",value:${coverage},` +
          `evaluator:"coverage",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"},` +
          `{metric:"row_validity",scope_key:"",status:"measured",value:${rowValidity},` +
          `evaluator:"rows",evaluator_digest:"${"c".repeat(64)}",input_digest:"${"d".repeat(64)}",measurement_kind:"script"}]}))`] } },
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
        acceptance: [{ kind: "metric", metric: "test_coverage", scope_key: "", operator: "at_least",
                       target: 0.9, tolerance: 0.000001, direction: "maximize" }],
        must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                          target: 1, tolerance: 0, direction: "maximize" }],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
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

describe("engine contract cycle", () => {
  it("records both an execution outcome and a contract outcome", async () => {
    const dir = await workspace();
    await runFlow({ workflow: workflow(0.95), workspaceDir: dir, runtime: new ScriptRuntime() });
    const state = await loadFlowState(dir);
    // The unit RAN and its objective was MET: two separate facts.
    expect(state?.units.repair.executionOutcome).toBe("completed");
    expect(state?.units.repair.contractOutcome).toBe("accepted");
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

  it("blocks the workspace when a protected metric falls", async () => {
    const dir = await workspace();
    await runFlow({ workflow: workflow(0.95, 0.7), workspaceDir: dir, runtime: new ScriptRuntime() })
      .catch(() => {});
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toMatch(/regress/);
    expect((state?.blocks ?? []).filter((block) => !block.cleared_at)).toHaveLength(1);
  });

  it("does not report a contract met when the objective was not measured", async () => {
    const dir = await workspace();
    const unmeasured = WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "repair", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
        acceptance: [{ kind: "metric", metric: "never_measured", scope_key: "", operator: "at_least",
                       target: 1, tolerance: 0, direction: "maximize" }],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } }],
    });
    await runFlow({ workflow: unmeasured, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});
    // Producing a valid output says nothing about an objective nobody measured.
    expect((await loadFlowState(dir))?.units.repair.contractOutcome).toBe("measurement_failed");
  });

  it("records the invocation the outcome belongs to", async () => {
    const dir = await workspace();
    await runFlow({ workflow: workflow(0.95), workspaceDir: dir, runtime: new ScriptRuntime() });
    expect((await loadFlowState(dir))?.units.repair.invocationId).toBeTruthy();
  });
});
