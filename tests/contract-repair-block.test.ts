import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlowRepairBlock } from "../src/lib/workflow/repair-block.js";
import { raiseBlock, activeBlocks } from "../src/lib/workflow/blocks.js";
import { initFlowState, loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "x" }] });
const block = {
  id: "b1", outcome: "regressed" as const, unit_key: "repair", objective: "obj1",
  before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
  changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
  corrective_capability: "restore_rows",
};

/** A corrective unit whose script rewrites the data file and emits a
 * measurement envelope reporting whatever value the test asks for. */
function correctiveUnit(value: number | null) {
  const envelope = value === null
    ? `{"version":1,"measurements":[{"metric":"row_validity","scope_key":"","status":"unavailable","reason":"could not read rows","evaluator":"rows","evaluator_digest":"${"a".repeat(64)}","input_digest":"${"b".repeat(64)}","measurement_kind":"script"}]}`
    : `{"version":1,"measurements":[{"metric":"row_validity","scope_key":"","status":"measured","value":${value},"evaluator":"rows","evaluator_digest":"${"a".repeat(64)}","input_digest":"${"b".repeat(64)}","measurement_kind":"script"}]}`;
  return {
    unitKey: "restore", reads: ["data/**"], writes: ["data/rows.csv"], owns: ["data/**"],
    outputs: [], envelopePath: "reports/measurements.json", writes_observations: ["row_validity"],
    command: { cmd: "node", args: ["-e",
      `const fs=require("node:fs");fs.mkdirSync("reports",{recursive:true});` +
      `fs.mkdirSync("data",{recursive:true});fs.writeFileSync("data/rows.csv","restored");` +
      `fs.writeFileSync("reports/measurements.json",${JSON.stringify(envelope)})`] },
  };
}

async function blocked(): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-repair-"));
  dirs.push(ws);
  await fs.mkdir(path.join(ws, "data"), { recursive: true });
  await fs.writeFile(path.join(ws, "data", "rows.csv"), "damaged", "utf-8");
  await saveFlowState(ws, raiseBlock(await initFlowState(workflow, ws), block));
  return ws;
}
const run = (ws: string, unit: ReturnType<typeof correctiveUnit>, capability = "restore_rows") =>
  runFlowRepairBlock({ workspaceDir: ws, blockId: "b1", capability,
    runtime: new ScriptRuntime(), workflow, unit });

describe("repair-block", () => {
  it("refuses a capability the block did not declare", async () => {
    // Authorization precedes any dispatch: running the wrong capability while
    // a block stands adds more changes nobody kept.
    const ws = await blocked();
    await expect(run(ws, correctiveUnit(1), "keep_going")).rejects.toThrow(/not the corrective action/);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("damaged");
  });

  it("dispatches the declared corrective action and commits its effects", async () => {
    const ws = await blocked();
    const result = await run(ws, correctiveUnit(1));
    expect(result.dispatched).toBe(true);
    expect(await fs.readFile(path.join(ws, "data", "rows.csv"), "utf-8")).toBe("restored");
  });

  it("re-measures the protected metric after the corrective action", async () => {
    const ws = await blocked();
    expect((await run(ws, correctiveUnit(1))).remeasured).toContain("row_validity ");
  });

  it("clears the block when the protected metric is restored", async () => {
    const ws = await blocked();
    const result = await run(ws, correctiveUnit(1));
    expect(result.cleared).toBe(true);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(0);
  });

  it("does not clear the block merely because the action returned", async () => {
    // The corrective action succeeding is not evidence the invariant is
    // restored; only a fresh measurement satisfying it clears the block.
    const ws = await blocked();
    const result = await run(ws, correctiveUnit(0.8));
    expect(result.dispatched).toBe(true);
    expect(result.cleared).toBe(false);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  });

  it("leaves the block standing when re-measurement is unavailable", async () => {
    const ws = await blocked();
    const result = await run(ws, correctiveUnit(null));
    expect(result.outcome).toBe("measurement_failed");
    expect(result.cleared).toBe(false);
  });

  it("records an interruption without clearing the block", async () => {
    const ws = await blocked();
    const failing = { ...correctiveUnit(1), command: { cmd: "node", args: ["-e", "process.exit(3)"] } };
    const result = await run(ws, failing);
    expect(result.cleared).toBe(false);
    expect(activeBlocks((await loadFlowState(ws))!)).toHaveLength(1);
  });

  it("refuses to run any other unit while the block stands", async () => {
    const ws = await blocked();
    const { runFlow } = await import("../src/lib/workflow/engine.js");
    const { DryRunRuntime } = await import("../src/lib/workflow/runtimes/dry-run.js");
    await expect(runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow(/blocked/i);
  });
});
