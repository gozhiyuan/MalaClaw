import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlowRepairBlock } from "../src/lib/workflow/repair-block.js";
import { raiseBlock, activeBlocks, blockClearance } from "../src/lib/workflow/blocks.js";
import { Block } from "../src/lib/workflow/blocks.js";
import { initFlowState, loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const criterion = (
  metric: string, operator: "at_least" | "at_most", target: number,
  direction: "maximize" | "minimize",
) => ({ kind: "metric" as const, metric, scope_key: "", operator, target, tolerance: 0, direction });

function envelope(metric: string, value: number | null): string {
  const measurement = value === null
    ? { metric, scope_key: "", status: "unavailable", reason: "could not read rows" }
    : { metric, scope_key: "", status: "measured", value };
  return JSON.stringify({
    version: 1,
    measurements: [{
      ...measurement, evaluator: metric,
      evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
      measurement_kind: "script",
    }],
  });
}

/** A workflow with the two halves a real repair needs: a catalog MUTATION that
 * changes the workspace, and a declared MEASUREMENT stage that judges it.
 *
 * They cannot be the same unit. The schema forbids a mutation from writing
 * observations, because a repair that grades its own change reports success
 * whatever it did. */
function workflow(metric: string, measured: number | null): WorkflowDef {
  return WorkflowDef.parse({
    ir_version: 2,
    tool_catalog: [{
      id: "restore_rows", owner: "x", kind: "mutation", runtime: "script",
      reads: ["data/**"], owns: ["data/**"], writes: ["data/rows.csv"], outputs: ["data/rows.csv"],
      corrective_capability: "operator",
      command: { cmd: process.execPath, args: ["-e",
        `const fs=require("node:fs");fs.mkdirSync("data",{recursive:true});` +
        `fs.writeFileSync("data/rows.csv","restored")`] },
    }],
    stages: [{
      id: "measure_rows", owner: "x", kind: "measurement", runtime: "script",
      reads: ["data/**"], writes_observations: [metric], outputs: ["reports/measurements.json"],
      command: { cmd: process.execPath, args: ["-e",
        `const fs=require("node:fs");fs.mkdirSync("reports",{recursive:true});` +
        `fs.writeFileSync("reports/measurements.json",${JSON.stringify(envelope(metric, measured))})`] },
    }],
  });
}

/** Records an observation the way the store itself would, so its sequence
 * counter advances. A hand-written sequence leaves the counter behind and the
 * next real measurement reserves the same number. */
async function plantObservation(ws: string, value: number): Promise<void> {
  const { appendObservation, reserveSequence } =
    await import("../src/lib/workflow/observations.js");
  await appendObservation(ws, ".malaclaw/observations", {
    metric: "row_validity", scope_key: "", value,
    evaluator: "row_validity", evaluator_digest: "a".repeat(64), input_digest: "c".repeat(64),
    sequence: await reserveSequence(ws, ".malaclaw/observations"),
    measured_at: new Date().toISOString(),
  });
}

const CORRECTIVE = {
  unitKey: "restore",
  reads: ["data/**"], writes: ["data/rows.csv"], owns: ["data/**"],
  outputs: ["data/rows.csv"],
  command: { cmd: process.execPath, args: ["-e",
    `const fs=require("node:fs");fs.mkdirSync("data",{recursive:true});` +
    `fs.writeFileSync("data/rows.csv","restored")`] },
};

async function blocked(
  wf: WorkflowDef, block: Partial<import("zod").input<typeof Block>> = {},
): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-"));
  dirs.push(ws);
  await fs.mkdir(path.join(ws, "data"), { recursive: true });
  await fs.writeFile(path.join(ws, "data", "rows.csv"), "damaged", "utf-8");
  await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
    id: "b1", outcome: "regressed", unit_key: "repair", objective: "obj1",
    before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
    criteria: [criterion("row_validity", "at_least", 1, "maximize")],
    measurement_stages: ["measure_rows"],
    observed_through: 0,
    changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
    corrective_capability: "restore_rows",
    ...block,
  }));
  return ws;
}

const run = (ws: string, wf: WorkflowDef, unit = CORRECTIVE, capability = "restore_rows") =>
  runFlowRepairBlock({ workspaceDir: ws, blockId: "b1", capability,
    runtime: new ScriptRuntime(), workflow: wf, backoffMs: 0, unit });

describe("repair-block", () => {
  it("refuses a capability the block did not declare", async () => {
    // Authorization precedes any dispatch: running the wrong capability while
    // a block stands adds more changes nobody kept.
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    await expect(run(ws, wf, CORRECTIVE, "keep_going")).rejects.toThrow(/not the corrective action/);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("damaged");
  }, 60_000);

  it("dispatches the declared corrective action and commits its effects", async () => {
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    const result = await run(ws, wf);
    expect(result.dispatched).toBe(true);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("restored");
  }, 60_000);

  it("re-measures the protected metric after the corrective action", async () => {
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    expect((await run(ws, wf)).remeasured).toContain("row_validity ");
  }, 60_000);

  it("clears the block when the protected metric is restored", async () => {
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    const result = await run(ws, wf);
    expect(result.cleared).toBe(true);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(0);
  }, 60_000);

  it("does not clear the block merely because the action returned", async () => {
    // The corrective action succeeding is not evidence the invariant is
    // restored; only a fresh measurement satisfying it clears the block.
    const wf = workflow("row_validity", 0.8);
    const ws = await blocked(wf);
    const result = await run(ws, wf);
    expect(result.dispatched).toBe(true);
    expect(result.cleared).toBe(false);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  }, 60_000);

  it("leaves the block standing when re-measurement is unavailable", async () => {
    const wf = workflow("row_validity", null);
    const ws = await blocked(wf);
    const result = await run(ws, wf);
    expect(result.cleared).toBe(false);
    expect(result.detail).toMatch(/no measurement newer than the block/);
  }, 60_000);

  it("records an interruption without clearing the block", async () => {
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    const failing = { ...CORRECTIVE, command: { cmd: process.execPath, args: ["-e", "process.exit(3)"] } };
    const result = await run(ws, wf, failing);
    expect(result.cleared).toBe(false);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  }, 60_000);

  it("refuses to run any other unit while the block stands", async () => {
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    const { runFlow } = await import("../src/lib/workflow/engine.js");
    const { DryRunRuntime } = await import("../src/lib/workflow/runtimes/dry-run.js");
    await expect(runFlow({ workflow: wf, workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow(/blocked/i);
  }, 60_000);

  it("judges a MINIMIZING metric in its own direction", async () => {
    // The reported false pass. `error_rate` was 0.10, an attempt drove it to
    // 0.20, and a repair brought it back to 0.15 — still half again as bad as
    // the value the block was raised to protect. Reconstructing the criterion
    // from the before-number alone rebuilt it as `at_least 0.10`/`maximize`,
    // which 0.15 satisfies, and the block cleared on a workspace that was
    // still worse than when it was blocked.
    const wf = workflow("error_rate", 0.15);
    const ws = await blocked(wf, {
      before: { "error_rate ": 0.1 }, after: { "error_rate ": 0.2 },
      criteria: [criterion("error_rate", "at_most", 0.1, "minimize")],
    });
    const result = await run(ws, wf);
    expect(result.cleared).toBe(false);
    expect(result.detail).toMatch(/does not satisfy error_rate/);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  }, 60_000);

  it("clears a minimizing metric once it is genuinely back under target", async () => {
    const wf = workflow("error_rate", 0.08);
    const ws = await blocked(wf, {
      before: { "error_rate ": 0.1 }, after: { "error_rate ": 0.2 },
      criteria: [criterion("error_rate", "at_most", 0.1, "minimize")],
    });
    expect((await run(ws, wf)).cleared).toBe(true);
  }, 60_000);

  it("runs the declared validators BEFORE the repair commits", async () => {
    // The corrective copy of the runner dispatched straight to the runtime and
    // committed whatever came back, so a repair could land output the
    // manifest's own validators would have rejected. Through the ordinary
    // pipeline they inspect the task workspace first, and the refused bytes
    // never reach the canonical tree.
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    const result = await run(ws, wf, {
      ...CORRECTIVE,
      validator_commands: [{ cmd: process.execPath, args: ["-e", "process.exit(3)"] }],
    });
    expect(result.cleared).toBe(false);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("damaged");
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  }, 60_000);

  it("journals the repair through the ordinary attempt lifecycle", async () => {
    // The corrective copy took no lease, claimed no idempotency key, wrote no
    // attempt journal and never recorded `measured` at all, so a crash
    // mid-repair was invisible to recovery.
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    await run(ws, wf);
    const raw = await fs.readFile(
      path.join(ws, ".malaclaw", "attempts", "restore.ndjson"), "utf-8").catch(() => "");
    expect(raw.split("\n").filter(Boolean).map((line) => JSON.parse(line).to))
      .toEqual(["prepared", "dispatched", "applied", "measured", "committed"]);
    // And the lease it held is released.
    expect(await fs.readdir(path.join(ws, ".malaclaw", "leases")).catch(() => []))
      .not.toContain("restore.json");
  }, 60_000);

  it("does not clear on evidence produced before the repair started", async () => {
    // Reported and reproduced: the block's floor separates evidence from before
    // the FAILURE, which is not the same question as "did this repair work".
    // A satisfying observation landed between the block and the repair — a
    // scheduled re-measurement, another unit's evaluator, an operator running
    // the stage by hand — and the repair's own measurement then came back
    // unavailable, yet the block cleared.
    const wf = workflow("row_validity", null);
    const ws = await blocked(wf);
    await plantObservation(ws, 1);

    const result = await run(ws, wf);
    expect(result.cleared).toBe(false);
    expect(result.detail).toMatch(/newer than this corrective attempt/);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  }, 60_000);

  it("still clears when the repair's own measurement is the one that satisfies it", async () => {
    // The same shape, with the repair actually working: a stale satisfying
    // record is present AND the repair's measurement agrees. What clears it is
    // the second one.
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf);
    await plantObservation(ws, 1);
    expect((await run(ws, wf)).cleared).toBe(true);
  }, 60_000);

  it("cannot be dispatched against a block no measurement can answer", async () => {
    // Nothing can judge it, so spending a model call and committing effects
    // could only ever end with the block still standing. The block is made
    // operator-owned as it is raised, so the refusal arrives at authorization
    // and names the one command that CAN resolve it.
    const wf = workflow("row_validity", 1);
    const ws = await blocked(wf, { criteria: [], measurement_stages: [] });
    const raised = activeBlocks((await loadFlowState(ws))!)[0]!;
    expect(raised.corrective_capability).toBe("operator");
    await expect(run(ws, wf)).rejects.toThrow(/not the corrective action/);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("damaged");
  }, 60_000);
});

describe("blockClearance", () => {
  const block = (over: Partial<import("zod").input<typeof Block>> = {}) => Block.parse({
    id: "b1", outcome: "regressed", unit_key: "u", objective: "obj",
    before: { "error_rate ": 0.1 }, after: { "error_rate ": 0.2 },
    criteria: [criterion("error_rate", "at_most", 0.1, "minimize")],
    measurement_stages: ["measure"], observed_through: 5,
    created_at: "2026-09-01T12:00:00.000Z", corrective_capability: "operator",
    ...over,
  });
  const observation = (value: number, sequence: number, evaluator_digest = "a".repeat(64)) => ({
    metric: "error_rate", scope_key: "", value, sequence, evaluator_digest,
  });

  it("ignores an observation taken before the block was raised", () => {
    // The reported staleness: a January observation cleared a block raised in
    // September, because operator resolution read the whole store and nothing
    // said which records post-date the failure.
    const clearance = blockClearance(block(), [observation(0.05, 3)]);
    expect(clearance.cleared).toBe(false);
    expect(clearance.cleared === false && clearance.reason)
      .toMatch(/no measurement newer than the block/);
  });

  it("accepts the same value once it is measured after the block", () => {
    expect(blockClearance(block(), [observation(0.05, 6)]).cleared).toBe(true);
  });

  it("prefers the latest FRESH record, never a later-listed stale one", () => {
    // Filtering by freshness has to happen before latest-wins, or a stale
    // record becomes the "current" value for its metric and shadows a fresh
    // one that disagrees.
    const clearance = blockClearance(block(), [observation(0.05, 6), observation(0.4, 4)]);
    expect(clearance.cleared).toBe(true);
  });

  it("refuses a block that records no observation floor", () => {
    const clearance = blockClearance(block({ observed_through: undefined }), [observation(0.05, 6)]);
    expect(clearance.cleared).toBe(false);
    expect(clearance.cleared === false && clearance.reason).toMatch(/no observation floor/);
  });

  it("refuses a value from a different evaluator than the one that raised it", () => {
    // A number is only comparable to the number it is being compared with. A
    // rebuilt script or a re-prompted judge produces a value on its own scale,
    // and letting one clear a block accepts evidence that was never measured
    // against the failure.
    const raised = block({ measured_by: { "error_rate ": "a".repeat(64) } });
    const clearance = blockClearance(raised, [observation(0.05, 6, "c".repeat(64))]);
    expect(clearance.cleared).toBe(false);
    expect(clearance.cleared === false && clearance.reason).toMatch(/different evaluator/);
  });

  it("accepts a rebased evaluator only when an operator says so", () => {
    const raised = block({ measured_by: { "error_rate ": "a".repeat(64) } });
    expect(blockClearance(raised, [observation(0.05, 6, "c".repeat(64))],
      { allowRebasedEvaluator: true }).cleared).toBe(true);
  });

  it("accepts the same evaluator without an override", () => {
    const raised = block({ measured_by: { "error_rate ": "a".repeat(64) } });
    expect(blockClearance(raised, [observation(0.05, 6)]).cleared).toBe(true);
  });

  it("refuses a block that records no typed criteria", () => {
    const clearance = blockClearance(block({ criteria: [] }), [observation(0.05, 6)]);
    expect(clearance.cleared).toBe(false);
    expect(clearance.cleared === false && clearance.reason).toMatch(/no typed criteria/);
  });
});

/** The corrective path when the capability is only ever run from a compiled
 * instance.
 *
 * The tool catalog entry is an authority CEILING; the materializer produces the
 * work order. `repair-block` used to dispatch the ceiling, so a capability
 * whose materializer writes the repair packet ran with no packet at all and the
 * worker failed on the missing input — a defect no test caught, because every
 * test used a capability that needed no materialization. */
describe("repair-block through the domain materializer", () => {
  const PACKET = "repair/fix-rows/packet.md";

  function materializingWorkflow(measured: number): WorkflowDef {
    // Writes the instance the engine reads, AND the packet the worker reads.
    // Both only exist if the materializer actually runs.
    const materializer = `
      const fs = require("node:fs");
      const argv = process.argv;
      const request = JSON.parse(fs.readFileSync(argv[argv.indexOf("--request") + 1], "utf-8"));
      const output = argv[argv.indexOf("--output") + 1];
      fs.mkdirSync("repair/fix-rows", { recursive: true });
      fs.writeFileSync(${JSON.stringify(PACKET)}, "restore every row named in the findings");
      fs.writeFileSync(output, JSON.stringify({
        version: 1, kind: "action_instance", from_template: "fix_rows",
        action_id: request.action_id, findings: request.finding_ids, strategy_key: ["restore-rows"],
        reads: ["data/**", ...request.required_inputs],
        owns: ["data/rows.csv"], writes: ["data/rows.csv"],
        acceptance: [{ kind: "metric", metric: "row_validity", scope_key: "",
                       operator: "at_least", target: 1, tolerance: 0, direction: "maximize" }],
        packet_path: ${JSON.stringify(PACKET)},
        attempt_ref: "attempt-from-materializer",
      }));
    `;
    // Fails unless the packet exists: exactly the reported reproduction.
    const worker = `
      const fs = require("node:fs");
      if (!fs.existsSync(${JSON.stringify(PACKET)})) process.exit(7);
      fs.mkdirSync("data", { recursive: true });
      fs.writeFileSync("data/rows.csv", "restored");
    `;
    return WorkflowDef.parse({
      ir_version: 2,
      tool_catalog: [{
        id: "fix_rows", owner: "eng", kind: "mutation", runtime: "script",
        reads: ["data/**", "repair/**"], owns: ["data/**"], writes: ["data/rows.csv"],
        outputs: ["data/rows.csv"], corrective_capability: "operator",
        command: { cmd: process.execPath, args: ["-e", worker] },
      }],
      stages: [
        {
          type: "action_dispatch", id: "improve", owner: "eng",
          plan_path: "reviews/plan.json", allowed_actions: ["fix_rows"],
          materializer: { cmd: process.execPath, args: ["-e", materializer, "--"] },
        },
        {
          id: "measure_rows", owner: "eng", kind: "measurement", runtime: "script",
          reads: ["data/**"], writes_observations: ["row_validity"],
          outputs: ["reports/measurements.json"],
          command: { cmd: process.execPath, args: ["-e",
            `const fs=require("node:fs");fs.mkdirSync("reports",{recursive:true});` +
            `fs.writeFileSync("reports/measurements.json",${JSON.stringify(envelope("row_validity", measured))})`] },
        },
      ],
    });
  }

  async function dispatchBlocked(
    wf: WorkflowDef, over: Partial<import("zod").input<typeof Block>> = {},
  ): Promise<string> {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-mat-"));
    dirs.push(ws);
    await fs.mkdir(path.join(ws, "data"), { recursive: true });
    await fs.writeFile(path.join(ws, "data", "rows.csv"), "damaged", "utf-8");
    await fs.mkdir(path.join(ws, "reviews"), { recursive: true });
    await fs.writeFile(path.join(ws, "reviews", "plan.json"), JSON.stringify({
      version: 1,
      findings: [{ id: "f1", summary: "rows are damaged", severity: "high" }],
      actions: [{ id: "fix-rows", tool: "fix_rows", finding_ids: ["f1"], rationale: "restore them" }],
    }), "utf-8");
    await saveFlowState(ws, raiseBlock(await initFlowState(wf, ws), {
      id: "b1", outcome: "regressed", unit_key: "improve.fix_rows[a1]", objective: "row_validity",
      before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
      criteria: [criterion("row_validity", "at_least", 1, "maximize")],
      measurement_stages: ["measure_rows"], observed_through: 0,
      changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
      corrective_capability: "fix_rows",
      dispatch: { stage_id: "improve", action_id: "fix-rows", tool: "fix_rows", finding_ids: ["f1"] },
      ...over,
    }));
    return ws;
  }

  const dispatchRun = (ws: string, wf: WorkflowDef) =>
    runFlowRepairBlock({
      workspaceDir: ws, blockId: "b1", capability: "fix_rows",
      runtime: new ScriptRuntime(), workflow: wf, backoffMs: 0,
      unit: {
        unitKey: "repair-block.fix_rows[b1]",
        reads: ["data/**", "repair/**"], writes: ["data/rows.csv"], owns: ["data/**"],
        outputs: ["data/rows.csv"],
        command: { cmd: process.execPath, args: ["-e", "process.exit(9)"] },
      },
    });

  it("runs the materializer and dispatches the instance it compiled", async () => {
    const wf = materializingWorkflow(1);
    const ws = await dispatchBlocked(wf);
    const result = await dispatchRun(ws, wf);

    // The packet the worker refuses to run without.
    expect(await fs.readFile(path.join(ws, PACKET), "utf-8")).toContain("restore every row");
    expect(result.cleared).toBe(true);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("restored");
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(0);
  }, 60_000);

  it("dispatches the instance's command, not the caller's template", async () => {
    // The caller above supplies a command that exits 9. If the template were
    // what ran, the repair would fail with that; the instance's own dispatch is
    // what the engine executes.
    const wf = materializingWorkflow(1);
    const ws = await dispatchBlocked(wf);
    await dispatchRun(ws, wf);
    const state = (await loadFlowState(ws))!;
    expect(state.units["repair-block.fix_rows[b1]"]?.executionOutcome).toBe("completed");
    // And the domain's own attempt identity travelled with it.
    expect(state.units["repair-block.fix_rows[b1]"]?.attemptRef).toBe("attempt-from-materializer");
  }, 60_000);

  it("refuses when the block records no dispatch identity to recompile from", async () => {
    // Fails closed rather than falling back to the template. Running the
    // ceiling is the defect this exists to prevent.
    const wf = materializingWorkflow(1);
    const ws = await dispatchBlocked(wf, { dispatch: undefined });
    const result = await dispatchRun(ws, wf);
    expect(result.cleared).toBe(false);
    expect(result.dispatched).toBe(false);
    expect(result.detail).toMatch(/only run from a materialized instance/);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("damaged");
  }, 60_000);

  it("refuses an instance that names a different template than the block authorized", async () => {
    // A block authorizes ONE capability, checked before anything runs. An
    // escalation belongs to the next planned round, not to a corrective
    // dispatch that would step around that authorization.
    const wf = materializingWorkflow(1);
    const escalating = WorkflowDef.parse({
      ...JSON.parse(JSON.stringify(wf)),
      stages: JSON.parse(JSON.stringify(wf.stages)).map((stage: { id: string; materializer?: unknown }) =>
        stage.id !== "improve" ? stage : {
          ...stage,
          materializer: { cmd: process.execPath, args: ["-e", `
            const fs = require("node:fs");
            const argv = process.argv;
            const request = JSON.parse(fs.readFileSync(argv[argv.indexOf("--request") + 1], "utf-8"));
            fs.writeFileSync(argv[argv.indexOf("--output") + 1], JSON.stringify({
              version: 1, kind: "action_instance", from_template: "something_else",
              action_id: request.action_id, findings: request.finding_ids, strategy_key: ["restore-rows"],
              reads: ["data/**", ...request.required_inputs],
              owns: ["data/rows.csv"], writes: ["data/rows.csv"],
              acceptance: [{ kind: "metric", metric: "row_validity", scope_key: "",
                             operator: "at_least", target: 1, tolerance: 0, direction: "maximize" }],
            }));
          `, "--"] },
        }),
    });
    const ws = await dispatchBlocked(escalating);
    const result = await dispatchRun(ws, escalating);
    expect(result.cleared).toBe(false);
    expect(result.detail).toMatch(/names template "something_else"/);
  }, 60_000);
});

/** What happens when the evidence store itself cannot be read.
 *
 * The dangerous direction is failing OPEN: an unreadable store silently read as
 * an empty one produces a floor of zero and no evaluator identity, which is the
 * weakest possible block manufactured at exactly the moment the workspace is
 * least trustworthy. Any record, from any evaluator, would then clear it. */
describe("a block raised while the observation store is unreadable", () => {
  it("refuses to be read as an empty store", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-store-"));
    dirs.push(ws);
    // A store path that is not a directory: readable, but not a store. Read as
    // emptiness this becomes "nothing has ever been measured", which is the
    // reading that weakens every block raised from here on.
    await fs.mkdir(path.join(ws, ".malaclaw"), { recursive: true });
    await fs.writeFile(path.join(ws, ".malaclaw", "observations"), "not a store", "utf-8");
    const { readAllObservations } = await import("../src/lib/workflow/observations.js");
    await expect(readAllObservations(ws, ".malaclaw/observations")).rejects.toThrow(/cannot read/);
  }, 30_000);

  it("produces a block no measurement can clear, naming the failure", () => {
    // What `blockBinding` records when the store throws: no criteria, no floor,
    // no evaluator identity, and the reason. `raiseBlock` then makes it
    // operator-owned, because nothing measurable is left to decide it.
    const raised = activeBlocks(raiseBlock({ blocks: [] }, {
      id: "b1", outcome: "regressed", unit_key: "u", objective: "row_validity",
      before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
      criteria: [], measurement_stages: [], measured_by: {}, observed_through: undefined,
      unbindable: "the observation store could not be read when this block was raised: ENOTDIR",
      created_at: "2026-09-01T12:00:00.000Z", corrective_capability: "restore_rows",
    }))[0]!;
    expect(raised.corrective_capability).toBe("operator");
    expect(raised.unbindable).toMatch(/could not be read/);
    expect(blockClearance(raised, [{
      metric: "row_validity", scope_key: "", value: 1, sequence: 99,
      evaluator_digest: "z".repeat(64),
    }]).cleared).toBe(false);
  });
});
