import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { raiseBlock, activeBlocks } from "../src/lib/workflow/blocks.js";
import { initFlowState, loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { runFlowRepairBlockCommand, runFlowResolveBlockCommand } from "../src/commands/flow.js";

/** The corrective path an OPERATOR actually takes.
 *
 * `runFlowRepairBlock` had a unit test and no caller: the CLI resolved the
 * block, printed "Dispatching…", and returned. An operator was told the repair
 * had started when nothing had — the block stayed standing, the workspace
 * stayed marked, and the only exercise the corrective subflow ever got was the
 * test that bypassed the command. */

const dirs: string[] = [];
const cwd = process.cwd();
afterEach(async () => {
  process.chdir(cwd);
  process.exitCode = undefined;
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const criterion = (
  metric: string, operator: "at_least" | "at_most", target: number,
  direction: "maximize" | "minimize" = "maximize",
) => ({ kind: "metric" as const, metric, scope_key: "", operator, target, tolerance: 0, direction });

const ENVELOPE = (value: number) => JSON.stringify({
  version: 1,
  measurements: [{
    metric: "row_validity", scope_key: "", status: "measured", value,
    evaluator: "rows", evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
    measurement_kind: "script",
  }],
});

function workflow(repaired: number): WorkflowDef {
  return WorkflowDef.parse({
    ir_version: 2,
    // The REPAIR: a mutation, which may not write observations. A repair that
    // grades its own change reports success whatever it did.
    tool_catalog: [{
      id: "restore_rows", owner: "eng", kind: "mutation", runtime: "script",
      reads: ["data/**"], owns: ["data/**"], writes: ["data/rows.csv"],
      outputs: ["data/rows.csv"],
      corrective_capability: "operator",
      command: { cmd: process.execPath, args: ["-e",
        `const fs=require("node:fs");fs.mkdirSync("data",{recursive:true});` +
        `fs.writeFileSync("data/rows.csv","restored")`] },
    }],
    // The MEASUREMENT the block actually clears on, found by what it declares
    // it writes rather than named at the command line.
    stages: [{
      id: "measure_rows", owner: "eng", kind: "measurement", runtime: "script",
      reads: ["data/**"], writes_observations: ["row_validity"],
      outputs: ["reports/measurements.json"],
      command: { cmd: process.execPath, args: ["-e",
        `const fs=require("node:fs");fs.mkdirSync("reports",{recursive:true});` +
        `fs.writeFileSync("reports/measurements.json",${JSON.stringify(ENVELOPE(repaired))})`] },
    }],
  });
}

async function blocked(repaired: number): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-cli-"));
  dirs.push(ws);
  await fs.mkdir(path.join(ws, "data"), { recursive: true });
  await fs.writeFile(path.join(ws, "data", "rows.csv"), "damaged", "utf-8");
  const wf = workflow(repaired);
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
    version: 1,
    project: { id: "repair-cli", attached_agents: ["eng"] },
    workflow: wf,
  }, null, 2)}\n`, "utf-8");
  await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
    id: "b1", outcome: "regressed", unit_key: "repair", objective: "obj1",
    before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
    criteria: [criterion("row_validity", "at_least", 1)],
    measurement_stages: ["measure_rows"], observed_through: 0,
    changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
    corrective_capability: "restore_rows",
  }));
  process.chdir(ws);
  return ws;
}

/** The shape a real repair takes: several protected metrics, produced by
 * several stages, on different runtimes. */
function multiMetricWorkflow(): WorkflowDef {
  const envelope = (metric: string, value: number) => JSON.stringify({
    version: 1,
    measurements: [{
      metric, scope_key: "", status: "measured", value,
      evaluator: metric, evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
      measurement_kind: "script",
    }],
  });
  const measure = (id: string, metric: string, value: number, out: string) => ({
    id, owner: "eng", kind: "measurement", runtime: "script",
    reads: ["data/**"], writes_observations: [metric], outputs: [out],
    command: { cmd: process.execPath, args: ["-e",
      `const fs=require("node:fs");fs.mkdirSync("reports",{recursive:true});` +
      `fs.writeFileSync(${JSON.stringify(out)},${JSON.stringify(envelope(metric, value))})`] },
  });
  return WorkflowDef.parse({
    ir_version: 2,
    tool_catalog: [{
      id: "revise_sections", owner: "eng", kind: "mutation", runtime: "script",
      reads: ["data/**"], owns: ["data/**"], writes: ["data/rows.csv"], outputs: ["data/rows.csv"],
      corrective_capability: "operator",
      command: { cmd: process.execPath, args: ["-e",
        `const fs=require("node:fs");fs.mkdirSync("data",{recursive:true});` +
        `fs.writeFileSync("data/rows.csv","restored")`] },
    }],
    stages: [
      measure("measure_round_metrics", "cited_sources", 20, "reports/round.json"),
      measure("acquire_claim_support", "claim_support", 1, "reports/claims.json"),
      measure("verify_citations", "citation_verification_status", 1, "reports/verify.json"),
    ],
  });
}

describe("malaclaw flow repair-block", () => {
  it("covers protected metrics across several measurement stages", async () => {
    // The reported reproduction: a revise_sections block protecting
    // claim_support, citation_verification_status and cited_sources failed with
    // "no declared measurement stage writes ..." because the CLI looked for ONE
    // stage producing all three. Real repairs never have one.
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-multi-"));
    dirs.push(ws);
    await fs.mkdir(path.join(ws, "data"), { recursive: true });
    await fs.writeFile(path.join(ws, "data", "rows.csv"), "damaged", "utf-8");
    const wf = multiMetricWorkflow();
    await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
      version: 1, project: { id: "multi", attached_agents: ["eng"] }, workflow: wf,
    }, null, 2)}\n`, "utf-8");
    await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
      id: "b1", outcome: "regressed", unit_key: "improve.revise_sections[a1]",
      objective: "claim_support",
      before: { "claim_support ": 1, "citation_verification_status ": 1, "cited_sources ": 18 },
      after: { "claim_support ": 0.8 },
      criteria: [
        criterion("claim_support", "at_least", 1),
        criterion("citation_verification_status", "at_least", 1),
        criterion("cited_sources", "at_least", 18),
      ],
      measurement_stages: ["measure_round_metrics", "acquire_claim_support", "verify_citations"],
      observed_through: 0,
      changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
      corrective_capability: "revise_sections",
    }));
    process.chdir(ws);

    await runFlowRepairBlockCommand("b1", "revise_sections");
    const state = (await loadFlowState(ws))!;
    expect(activeBlocks(state)).toHaveLength(0);
    // Every protected metric was remeasured, by the stage that declares it.
    // The envelopes stay in each measurement's isolated workspace — a
    // measurement observes, it does not write to the canonical tree — so the
    // evidence is in the engine-owned observation store.
    const store = path.join(ws, ".malaclaw", "observations");
    expect(await fs.readdir(store)).toEqual(
      expect.arrayContaining(["citation_verification_status", "claim_support", "cited_sources"]));
  }, 120_000);


  it("runs the corrective action and clears the block on a fresh measurement", async () => {
    const ws = await blocked(1);
    await runFlowRepairBlockCommand("b1", "restore_rows");

    // The effect actually landed in the canonical workspace, through the
    // ordinary transactional commit rather than beside it.
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("restored");
    const state = (await loadFlowState(ws))!;
    expect(activeBlocks(state)).toHaveLength(0);
    expect(process.exitCode ?? 0).toBe(0);
  }, 120_000);

  it("leaves the block standing when the fresh measurement does not satisfy it", async () => {
    // The corrective action succeeding is not evidence. Only the measurement is.
    const ws = await blocked(0.8);
    await runFlowRepairBlockCommand("b1", "restore_rows");
    const state = (await loadFlowState(ws))!;
    expect(activeBlocks(state)).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  }, 120_000);

  it("refuses a capability the block did not declare", async () => {
    await blocked(1);
    await expect(runFlowRepairBlockCommand("b1", "not_in_catalog"))
      .rejects.toThrow(/not in this workflow's tool catalog/);
  }, 120_000);

  it("refuses when the workflow no longer declares the stage that measured it", async () => {
    // A block names the stages that produce its criteria. If the manifest has
    // since dropped one, nothing can produce the fresh observation the block
    // clears on, and dispatching the repair would leave it standing for a
    // reason nobody could act on.
    const ws = await blocked(1);
    const manifest = JSON.parse(await fs.readFile(path.join(ws, "malaclaw.yaml"), "utf-8"));
    manifest.workflow.stages[0].id = "measure_something_else";
    await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
    await expect(runFlowRepairBlockCommand("b1", "restore_rows"))
      .rejects.toThrow(/no longer declares measure_rows/);
  }, 120_000);

  it("refuses a stale observation as evidence for an operator resolution", async () => {
    // The reported staleness, at the operator path: a January observation
    // cleared a block raised in September. The floor stamped on the block is
    // what tells one from the other.
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-resolve-stale-"));
    dirs.push(ws);
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "eng" }] });
    await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
      version: 1, project: { id: "stale", attached_agents: ["eng"] }, workflow: wf,
    }, null, 2)}\n`, "utf-8");
    const { appendObservation } = await import("../src/lib/workflow/observations.js");
    await appendObservation(ws, ".malaclaw/observations", {
      metric: "latex_build_status", scope_key: "", value: 1,
      evaluator: "latex", evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
      sequence: 3, measured_at: "2026-01-04T09:00:00.000Z",
    });
    await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
      id: "b1", outcome: "operator_required", unit_key: "build", objective: "toolchain",
      before: { "latex_build_status ": 1 }, after: { "latex_build_status ": 0 },
      criteria: [criterion("latex_build_status", "at_least", 1)],
      measurement_stages: ["a"],
      // Raised in September, after the January record above.
      observed_through: 9,
      changed_files: [], created_at: "2026-09-01T12:00:00.000Z",
      corrective_capability: "operator",
    }));
    process.chdir(ws);

    await runFlowResolveBlockCommand("b1", "the toolchain was already fine in January");
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  }, 60_000);
});

describe("malaclaw flow resolve-block", () => {
  async function operatorBlocked(measured?: number): Promise<string> {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-resolve-"));
    dirs.push(ws);
    const wf = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "eng" }] });
    await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
      version: 1, project: { id: "resolve", attached_agents: ["eng"] }, workflow: wf,
    }, null, 2)}\n`, "utf-8");
    await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
      id: "b1", outcome: "operator_required", unit_key: "build", objective: "toolchain",
      before: { "latex_build_status ": 1 }, after: { "latex_build_status ": 0 },
      criteria: [criterion("latex_build_status", "at_least", 1)],
      measurement_stages: ["a"], observed_through: 0,
      changed_files: [], created_at: "2026-09-01T12:00:00.000Z",
      corrective_capability: "operator",
    }));
    if (measured !== undefined) {
      const { appendObservation } = await import("../src/lib/workflow/observations.js");
      await appendObservation(ws, ".malaclaw/observations", {
        metric: "latex_build_status", scope_key: "", value: measured,
        evaluator: "latex", evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
        sequence: 1, measured_at: new Date().toISOString(),
      });
    }
    process.chdir(ws);
    return ws;
  }

  it("clears an operator block once a fresh measurement agrees", async () => {
    const ws = await operatorBlocked(1);
    await runFlowResolveBlockCommand("b1", "installed a TeX distribution on the runner");
    const state = (await loadFlowState(ws))!;
    expect(activeBlocks(state)).toHaveLength(0);
    expect(state.blocks[0]!.resolution).toContain("installed a TeX distribution");
  }, 60_000);

  it("refuses while the protected measurement still disagrees", async () => {
    // An operator saying the environment is fixed is a claim about the world.
    // The measurement is how the workspace checks it.
    const ws = await operatorBlocked(0);
    await runFlowResolveBlockCommand("b1", "I fixed it");
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  }, 60_000);

  it("records an explicit override as an override", async () => {
    const ws = await operatorBlocked(0);
    await runFlowResolveBlockCommand("b1", "objective withdrawn for this run", { force: true });
    const state = (await loadFlowState(ws))!;
    expect(activeBlocks(state)).toHaveLength(0);
    // A forced clearance is not the same claim as a measured one, and the
    // history has to say which it was.
    expect(state.blocks[0]!.resolution).toContain("operator override (unmeasured)");
  }, 60_000);

  it("sends a repairable block to repair-block instead", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-resolve-wrong-"));
    dirs.push(ws);
    const wf = workflow(1);
    await fs.writeFile(path.join(ws, "malaclaw.yaml"), `${JSON.stringify({
      version: 1, project: { id: "resolve", attached_agents: ["eng"] }, workflow: wf,
    }, null, 2)}\n`, "utf-8");
    await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
      id: "b1", outcome: "regressed", unit_key: "repair", objective: "obj1",
      before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
      criteria: [criterion("row_validity", "at_least", 1)],
      measurement_stages: ["measure_rows"], observed_through: 0,
      changed_files: [], created_at: "2026-09-01T12:00:00.000Z",
      corrective_capability: "restore_rows",
    }));
    process.chdir(ws);
    await expect(runFlowResolveBlockCommand("b1", "asserting it is fine"))
      .rejects.toThrow(/repair-block b1 --capability restore_rows/);
  }, 60_000);
});
