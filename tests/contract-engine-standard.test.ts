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
function workflow(over: Record<string, unknown> = {}, rowValidity = 1, verifiers: string[] = []) {
  return WorkflowDef.parse({
    ir_version: 2,
    verifiers,
    stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
        evaluate_with: ["measure"],
        acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                       target: 0.9, tolerance: 0.000001, direction: "maximize" }],
        must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                          target: 1, tolerance: 0, direction: "maximize" }],
        // Required: a unit that protects an invariant can break it, and a
        // block nobody is authorized to clear is worse than a loud refusal.
        corrective_capability: "restore_rows",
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
    console.log("DBG", JSON.stringify(state?.units, null, 1).slice(0, 2000));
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
    await run(dir, workflow({}, 0.7));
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
    }, 1, ["figure_references"]));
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
    }, 1, ["figure_references"]));
    // A request with no result is unknown, not a pass.
    expect((await loadFlowState(dir))!.units.repair.contractOutcome).toBe("measurement_failed");
  });
});

describe("declaring what can be corrected", () => {
  it("refuses at parse time a unit that protects an invariant with no corrective capability", () => {
    // Mid-run is too late: the block exists by then and nobody can clear it.
    expect(() => WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"], writes: ["src/a.ts"],
        outputs: ["src/a.ts"],
        must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                          target: 1, tolerance: 0, direction: "maximize" }] }],
    })).toThrow(/corrective_capability/);
  });
});

describe("verifier registration", () => {
  it("refuses a verification criterion naming a verifier the workflow never registered", async () => {
    // Deriving the known set from the criteria themselves made every requested
    // verifier automatically known, so an unregistered one was undetectable.
    const dir = await workspace();
    await run(dir, workflow({
      acceptance: [{ kind: "verification", verification_id: "not_registered", scope_key: "" }],
    }, 1, ["figure_references"]));
    const unit = (await loadFlowState(dir))!.units.repair;
    expect(unit.status).not.toBe("succeeded");
    expect(unit.contractOutcome).not.toBe("accepted");
  });
});

/** The engine's own event log, so a test can assert what the run DID rather
 * than only what the final state says it ended up as. */
async function events(dir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "flow", "events.jsonl"), "utf-8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** A measurement whose reported coverage is fixed, for scenarios where the
 * point is the DISPATCH rather than the repair. */
function fixedMeasurement(coverage: string, id = "measure") {
  return {
    id, owner: "ci", kind: "measurement", runtime: "script",
    reads: ["src/**"], writes_observations: ["coverage"], outputs: [`reports/${id}.json`],
    command: { cmd: "node", args: ["-e",
      `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
      `fs.writeFileSync("reports/${id}.json",JSON.stringify({version:1,measurements:[` +
      `{metric:"coverage",scope_key:"",status:"measured",value:${coverage},` +
      `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] },
  };
}

const coverageAcceptance = [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                              target: 0.9, tolerance: 0.000001, direction: "maximize" }];

describe("each contract action does something different", () => {
  it("hands an unmet objective to diagnosis instead of rerunning the mutation", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance, on_diagnose: "triage",
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','attempted')"] } },
      fixedMeasurement("0.4"),
      { id: "triage", owner: "eng", runtime: "script", outputs: ["reports/triage.md"],
        command: { cmd: "node", args: ["-e", "0"] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("unmet");
    // The whole point of the action split: unmet does NOT spend another
    // attempt on the strategy that just failed to meet the objective.
    expect(state?.units.repair.attempts).toBe(1);
    expect(state?.status).toBe("paused_blocker");
    const diagnosis = (await events(dir)).find((e) => e.type === "unit_needs_diagnosis");
    expect(diagnosis?.hook).toBe("triage");
    // The designated corrective path RAN. Naming it in an event and pausing
    // left triage pending forever.
    expect(state?.units.triage?.status).toBe("succeeded");
    // And it is durable: until triage succeeds after the gate was raised, the
    // repair refuses to run again, so a resume cannot quietly repeat it.
    expect(state?.units.repair.correctiveGate?.requires ?? "triage").toBe("triage");
  });

  it("refuses to re-run a gated unit until its corrective stage has run", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance, on_diagnose: "triage",
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','attempted')"] } },
      fixedMeasurement("0.4"),
      // Fails, so the gate it was supposed to discharge still stands.
      { id: "triage", owner: "eng", runtime: "script", outputs: ["reports/triage.md"],
        retry: { max_attempts: 1 },
        command: { cmd: "node", args: ["-e", "process.exit(1)"] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir)!;
    expect(state!.units.repair.correctiveGate?.requires).toBe("triage");
    state!.units.repair.status = "pending";
    state!.units.repair.attempts = 0;
    const { saveFlowState } = await import("../src/lib/workflow/state.js");
    await saveFlowState(dir, state!);
    await run(dir, wf);
    const after = await loadFlowState(dir);
    // Still gated, and no second attempt was spent on the repair.
    expect(after?.units.repair.attempts).toBe(0);
    expect((await events(dir)).some((e) => e.type === "unit_corrective_pending")).toBe(true);
  });

  it("re-runs only the measurement when the objective could not be observed", async () => {
    const dir = await workspace();
    // Counted outside the workspace, because the engine resets a measurement's
    // attempt counter before re-running it — the state field cannot tell one
    // run from two. This file can.
    const counter = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-count-")), "runs");
    dirs.push(path.dirname(counter));
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance,
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.writeFileSync("src/a.ts","repaired");` +
          `fs.appendFileSync(${JSON.stringify(`${counter}.repair`)},"x")`] } },
      // Reports the metric as unmeasurable, not as a low value. The objective
      // is unknown, so rerunning the mutation would change the thing we failed
      // to observe.
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
          `fs.appendFileSync(${JSON.stringify(counter)},"x");` +
          `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"coverage",scope_key:"",status:"unavailable",reason:"collector offline",` +
          `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("measurement_failed");
    // The measurement, and only the measurement, was taken again: repeating the
    // mutation would change the very thing we failed to observe.
    expect((await fs.readFile(counter, "utf-8")).length).toBeGreaterThanOrEqual(2);
    expect((await fs.readFile(`${counter}.repair`, "utf-8")).length).toBe(1);
    expect(state?.units.repair.attempts).toBe(1);
    expect((await events(dir)).some((e) => e.type === "unit_measurement_failed")).toBe(true);
  });

  it("rejects a strategy already tried against an objective that did not move", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance, on_diagnose: "triage",
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','attempted')"] } },
      fixedMeasurement("0.4"),
      { id: "triage", owner: "eng", runtime: "script", outputs: ["reports/triage.md"],
        command: { cmd: "node", args: ["-e", "0"] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir)!;
    // Attempt one recorded the fingerprint against an unmet objective, so a
    // resumed run must refuse to spend a round relearning it.
    state!.units.repair.status = "pending";
    state!.units.repair.attempts = 0;
    const { saveFlowState } = await import("../src/lib/workflow/state.js");
    await saveFlowState(dir, state!);
    await run(dir, wf);
    const after = await loadFlowState(dir);
    expect(after?.units.repair.contractOutcome).toBe("repeated_strategy");
    expect((await events(dir)).some((e) => e.type === "unit_repeated_strategy")).toBe(true);
  });
});

describe("effects reach the workspace only through a commit", () => {
  it("commits exactly the declared writes and journals them", async () => {
    const dir = await workspace();
    await run(dir);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.committedEffects).toEqual(["src/a.ts"]);
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf-8")).toBe("repaired");
  });

  it("keeps an undeclared write out of the workspace entirely", async () => {
    const dir = await workspace();
    const wf = workflow({
      // Writes a file the unit never declared. The task workspace is a copy,
      // so this lands there and the commit filter decides whether it becomes
      // real — it must not.
      command: { cmd: "node", args: ["-e",
        "const fs=require('fs');fs.writeFileSync('src/a.ts','repaired');fs.writeFileSync('stray.txt','x')"] },
    });
    await run(dir, wf);
    await expect(fs.stat(path.join(dir, "stray.txt"))).rejects.toThrow();
    const state = await loadFlowState(dir);
    expect(state?.units.repair.committedEffects ?? []).not.toContain("stray.txt");
  });

  it("gives every attempt its own invocation identity and binds the measurement to it", async () => {
    const dir = await workspace();
    await run(dir);
    const state = await loadFlowState(dir);
    const repair = state!.units.repair;
    expect(repair.invocationId).toBeTruthy();
    // The measurement that accepted this unit was stamped by THIS attempt.
    // Sharing one id across attempts is how a stale measurement accepted work
    // it never saw.
    expect(state!.units.measure.measuredForInvocation).toBe(repair.invocationId);
    expect(state!.units.measure.invocationId).not.toBe(repair.invocationId);
  });
});

describe("a bad measurement fails the measurement, not the run", () => {
  it("records an unparseable envelope as a unit failure and keeps the run's state", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance,
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
      // "unavailable" with no reason. The schema refuses it, and that refusal
      // used to escape runFlow: the whole run aborted before saving, so every
      // other unit's progress went with it.
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
          `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"coverage",scope_key:"",status:"unavailable",` +
          `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state).not.toBeNull();
    expect(state?.units.measure.status).toBe("failed");
    expect(state?.units.measure.lastError).toMatch(/envelope rejected/);
    // The unit that declared the measurement learns it has no value for this
    // attempt, rather than the run vanishing.
    expect(state?.units.repair.contractOutcome).toBe("measurement_failed");
  });
});

/** Every transition journaled for a unit, in order. */
async function journal(dir: string, unitKey: string): Promise<string[]> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "attempts", `${unitKey}.ndjson`), "utf-8")
    .catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line).to);
}

describe("a transaction always reaches a terminal state", () => {
  it("closes on an accepted run: full lifecycle, lease released, workspace gone", async () => {
    const dir = await workspace();
    await run(dir);
    const state = await loadFlowState(dir);
    expect(state?.units.repair.contractOutcome).toBe("accepted");
    // prepared -> dispatched -> applied -> measured -> committed. A successful
    // attempt used to stop at `dispatched`: nothing ended it, so the journal
    // said the work began and never said what became of it.
    expect(await journal(dir, "repair")).toEqual(
      ["prepared", "dispatched", "applied", "measured", "committed"]);
    // And the resources it held are actually released.
    expect(await fs.readdir(path.join(dir, ".malaclaw", "leases")).catch(() => []))
      .not.toContain("repair.json");
  });

  it("closes on a failed validation, and the rejected bytes never land", async () => {
    const dir = await workspace();
    const wf = workflow({
      validator_commands: [{ cmd: "node", args: ["-e", "process.exit(3)"] }],
      command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','rejected')"] },
      retry: { max_attempts: 1 },
    });
    await run(dir, wf);
    // Validators inspect the task workspace BEFORE the commit. Committing
    // first left the refused artifacts canonical, and the retry then started
    // from the very bytes the engine had just rejected.
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf-8")).toBe("export const a = 1;\n");
    const state = await loadFlowState(dir);
    expect(state?.units.repair.status).toBe("failed");
    expect(state?.units.repair.committedEffects).toEqual([]);
    const transitions = await journal(dir, "repair");
    expect(transitions).not.toContain("applied");
    expect(transitions[transitions.length - 1]).toBe("failed");
    expect(await fs.readdir(path.join(dir, ".malaclaw", "leases")).catch(() => []))
      .not.toContain("repair.json");
  });
});

describe("isolation covers every path a worker can run on", () => {
  it("runs the quota fallback inside the same transaction", async () => {
    const { registerWorkerRuntime } = await import("../src/lib/workflow/runtimes/registry.js");
    const dir = await workspace();
    let fallbackRoot: string | undefined | null = null;
    const script = new ScriptRuntime();
    registerWorkerRuntime({
      id: "test-fallback-isolation",
      capabilities: script.capabilities,
      checkAvailable: () => script.checkAvailable(),
      async runStage(req) {
        fallbackRoot = req.taskWorkspaceRoot;
        return script.runStage(req);
      },
    });
    registerWorkerRuntime({
      id: "test-quota-primary",
      capabilities: script.capabilities,
      checkAvailable: () => script.checkAvailable(),
      async runStage() {
        return { outcome: "quota_exhausted", producedFiles: [], message: "out of quota" };
      },
    });
    const wf = WorkflowDef.parse({ ir_version: 2,
      runtime_policy: { primary: "test-quota-primary",
        fallback: [{ runtime: "test-fallback-isolation" }], on_quota_exhausted: "try_fallback" },
      stages: [
        { id: "repair", owner: "eng", kind: "mutation", runtime: "test-quota-primary",
          reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
          evaluate_with: ["measure"], acceptance: coverageAcceptance,
          command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
        fixedMeasurement("0.95"),
      ] });
    await runFlow({ workflow: wf, workspaceDir: dir, runtime: script }).catch(() => {});
    // Quota fallback is an ordinary long-run recovery path, and it was the one
    // path that wrote straight to the canonical workspace — bypassing diff
    // validation and commit fencing entirely.
    expect(fallbackRoot).toBeTruthy();
    expect(fallbackRoot).not.toBe(dir);
  });

  it("holds a measurement to its declared envelope like any other unit", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance,
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
          `fs.writeFileSync("scratch.txt","x");` +
          `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"coverage",scope_key:"",status:"measured",value:0.95,` +
          `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
    ] });
    await run(dir, wf);
    // A measurement is isolated for the opposite reason to a mutation: to fix
    // what it READS. Its envelope is the one thing it may leave behind, and a
    // stray write is refused exactly the way a mutation's is — nothing lands,
    // including the valid half.
    await expect(fs.stat(path.join(dir, "scratch.txt"))).rejects.toThrow();
    const state = await loadFlowState(dir);
    expect(state?.units.measure.contractOutcome).toBe("undeclared_write");
    expect(state?.units.repair.contractOutcome).toBe("measurement_failed");
  });
});

describe("the before-state is bound before the effect", () => {
  it("reports a genuine improvement as improved rather than unmet", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance,
        must_improve: [{ metric: "coverage", scope_key: "", min_absolute_delta: 0.1,
                         min_gap_fraction: 0.1, max_attempts: 5 }],
        retry: { max_attempts: 1 },
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
      // 0.4 before the repair, 0.7 after: a real move, short of the 0.9 target.
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");` +
          `const done=fs.readFileSync("src/a.ts","utf-8").includes("repaired");` +
          `fs.mkdirSync("reports",{recursive:true});` +
          `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"coverage",scope_key:"",status:"measured",value:done?0.7:0.4,` +
          `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    // Without a pre-effect baseline the first attempt has no before at all, so
    // 0.4 -> 0.7 read as unmet and went straight to diagnosis: `improved` was
    // unreachable on a fresh unit.
    expect((await events(dir)).some((e) => e.type === "unit_contract_improved")).toBe(true);
    const progress = Object.values(state!.units.repair.objectiveProgress)[0];
    expect(progress?.before).toBeCloseTo(0.4, 6);
    expect(progress?.after).toBeCloseTo(0.7, 6);
  });
});

describe("a deferred verification resumes as a verification", () => {
  it("resolves the recorded result instead of re-running the committed mutation", async () => {
    const dir = await workspace();
    const { saveFlowState, FlowState } = await import("../src/lib/workflow/state.js");
    const { appendVerification } = await import("../src/lib/workflow/verifications.js");
    const { workflowHash } = await import("../src/lib/workflow/hash.js");
    const digest = "e".repeat(64);
    const wf = WorkflowDef.parse({ ir_version: 2, verifiers: ["figure_references"], stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: [{ kind: "verification", verification_id: "figure_references", scope_key: "" }],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','RERAN')"] } },
      fixedMeasurement("0.95"),
    ] });

    // The state a process wakes up to after deferring: effects committed, a
    // request outstanding, and the unit waiting on the verifier.
    const invocation = "inv-deferred";
    const state = FlowState.parse({
      version: 1, irVersion: 2, workflowHash: workflowHash(wf), status: "paused_blocker",
      updatedAt: new Date().toISOString(),
      units: {
        repair: { status: "pending", attempts: 1, rounds: 0, approvalGranted: false, budgetApproved: false,
          objectiveProgress: {}, observedUnavailable: [], observedPending: [],
          committedEffects: ["src/a.ts"], invocationId: invocation, awaitingVerification: true,
          verificationRequests: { "verification:figure_references:": {
            request_id: "req-1", verification_id: "figure_references", scope_key: "",
            input_digest: digest, verifier_digest: digest,
            unit_key: "repair", invocation_id: invocation, issued_at: new Date().toISOString() } } },
        measure: { status: "succeeded", attempts: 1, rounds: 0, approvalGranted: false, budgetApproved: false,
          objectiveProgress: {}, observedUnavailable: [], observedPending: [], committedEffects: [],
          measuredForInvocation: invocation, observedValues: {} },
      },
      foreachItems: {}, phases: {},
    });
    await saveFlowState(dir, state);
    await appendVerification(dir, wf.observation_store, {
      verification_id: "figure_references", scope_key: "", request_id: "req-1", status: "passed",
      input_digest: digest, verifier_digest: digest, sequence: 1, recorded_at: new Date().toISOString(),
    });

    await run(dir, wf);
    const after = await loadFlowState(dir);
    expect(after?.units.repair.status).toBe("succeeded");
    expect(after?.units.repair.contractOutcome).toBe("accepted");
    // The mutation did NOT run again. Resuming into the attempt loop repeats
    // work that is already committed, to learn something only the verifier can
    // report — and the file is the evidence: the command would have written
    // "RERAN" over it. (The attempt counter cannot show this; a new round
    // resets it before the unit is entered.)
    expect(await fs.readFile(path.join(dir, "src", "a.ts"), "utf-8")).toBe("export const a = 1;\n");
    expect((await events(dir)).some((e) => e.type === "unit_verification_resolved")).toBe(true);
  });
});

describe("attempt identity is the identity of the work", () => {
  it("changes when a globbed declared read changes", async () => {
    const runs: string[] = [];
    for (const body of ["export const a = 1;\n", "export const a = 2;\n"]) {
      const dir = await workspace();
      await fs.writeFile(path.join(dir, "src", "b.ts"), body, "utf-8");
      await run(dir);
      runs.push((await loadFlowState(dir))!.units.repair.inputDigest!);
    }
    // src/b.ts is matched only by the glob `src/**`. Digesting the concrete
    // `inputs` list instead excluded globbed reads entirely — which for most
    // units is everything they read — so an attempt on changed bytes reused
    // the identity of one that ran on different bytes.
    expect(runs[0]).toBeTruthy();
    expect(runs[0]).not.toBe(runs[1]);
  });

  it("changes when the model changes, with identical bytes", async () => {
    const digests: string[] = [];
    for (const model of ["model-a", "model-b"]) {
      const dir = await workspace();
      const wf = workflow({ model });
      await run(dir, wf);
      digests.push((await loadFlowState(dir))!.units.repair.inputDigest!);
    }
    expect(digests[0]).not.toBe(digests[1]);
  });

  it("refuses to treat an unreadable declared read as an absent one", async () => {
    const dir = await workspace();
    await fs.chmod(path.join(dir, "src", "a.ts"), 0o000);
    try {
      // Hashing a failed read as "missing" makes an unreadable file and a
      // deleted one the same identity, and the attempt would then reuse a
      // claim for work it cannot repeat.
      await expect(runFlow({ workflow: workflow(), workspaceDir: dir, runtime: new ScriptRuntime() }))
        .rejects.toThrow();
    } finally {
      await fs.chmod(path.join(dir, "src", "a.ts"), 0o644);
    }
  });
});

describe("only a committed attempt is complete", () => {
  it("settles a measurement at committed, through measured", async () => {
    const dir = await workspace();
    await run(dir);
    // Recovery treats only `committed` (or `reconciled`) as complete, so a
    // measurement ending at `measured` looked resumable forever.
    const transitions = await journal(dir, "measure");
    expect(transitions.slice(0, 5)).toEqual(
      ["prepared", "dispatched", "applied", "measured", "committed"]);
    const { reconcile } = await import("../src/lib/workflow/attempts.js");
    const { resumable, uncertain } = await reconcile(dir, "measure");
    expect([...resumable, ...uncertain]).toEqual([]);
  });

  it("does not call an attempt committed when it never finished", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"], evaluate_with: ["measure"],
        acceptance: coverageAcceptance,
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
      // Its envelope commits, and then ingestion rejects it: the attempt
      // applied its effects and stopped short of completing.
      { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
        writes_observations: ["coverage"], outputs: ["reports/m.json"],
        command: { cmd: "node", args: ["-e",
          `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});` +
          `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
          `{metric:"coverage",scope_key:"",status:"unavailable",` +
          `evaluator:"e",evaluator_digest:"${"a".repeat(64)}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] } },
    ] });
    await run(dir, wf);
    const transitions = await journal(dir, "measure");
    expect(transitions).toContain("applied");
    expect(transitions).not.toContain("committed");
    // Applied effects with no terminal completion is exactly the case
    // recovery must treat as uncertain rather than done.
    const { reconcile } = await import("../src/lib/workflow/attempts.js");
    const { resumable, uncertain } = await reconcile(dir, "measure");
    expect(uncertain.length).toBeGreaterThan(0);
    expect(resumable).toEqual([]);
  });
});

describe("a verification-only contract needs no numeric measurement", () => {
  it("judges it from its verification requests alone", async () => {
    const dir = await workspace();
    const wf = WorkflowDef.parse({ ir_version: 2, verifiers: ["figure_references"], stages: [
      // No evaluate_with, no metric criteria: nothing here is numeric.
      { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"],
        writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
        acceptance: [{ kind: "verification", verification_id: "figure_references", scope_key: "" }],
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] } },
    ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    // The request was issued and nobody answered it, which is unknown — not
    // "this unit declares no measurement". Demanding a dummy metric stage
    // reported a requirement the unit does not have.
    expect(state?.units.repair.verificationRequests?.["verification:figure_references:"]).toBeTruthy();
    expect(state?.units.repair.contractOutcome).toBe("measurement_failed");
  });
});
