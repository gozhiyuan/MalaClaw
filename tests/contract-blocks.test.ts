import { describe, it, expect } from "vitest";
import {
  raiseBlock, activeBlocks, assertRunnable, clearBlock,
  authorizedCorrective, BlockedWorkspaceError,
} from "../src/lib/workflow/blocks.js";

/** A block a repair can actually clear: typed criteria, a stage that produces
 * them, and a floor telling fresh evidence from stale. Anything less is
 * operator-owned, which is the invariant exercised below. */
const block = {
  id: "b1", outcome: "regressed" as const, unit_key: "repair", objective: "obj1",
  before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
  criteria: [{
    kind: "metric" as const, metric: "row_validity", scope_key: "",
    operator: "at_least" as const, target: 1, tolerance: 0, direction: "maximize" as const,
  }],
  measurement_stages: ["measure_rows"], observed_through: 0,
  changed_files: ["data/rows.csv"], created_at: "2026-09-01T12:00:00.000Z",
  corrective_capability: "restore_rows",
};

describe("blocked workspace", () => {
  it("records a block with its snapshot and changed files", () => {
    const state = raiseBlock({ blocks: [] }, block);
    expect(activeBlocks(state)[0].changed_files).toEqual(["data/rows.csv"]);
    expect(activeBlocks(state)[0].before["row_validity "]).toBe(1);
  });

  it("refuses ordinary execution and names the standing block", () => {
    const state = raiseBlock({ blocks: [] }, block);
    expect(() => assertRunnable(state)).toThrow(BlockedWorkspaceError);
    try { assertRunnable(state); } catch (error) {
      expect((error as Error).message).toMatch(/b1/);
      expect((error as Error).message).toMatch(/repair-block/);
    }
  });

  it("authorizes only the designated corrective capability", () => {
    const state = raiseBlock({ blocks: [] }, block);
    expect(authorizedCorrective(state, "b1", "restore_rows")).toBe(true);
    expect(authorizedCorrective(state, "b1", "keep_going")).toBe(false);
  });

  it("gives a block no measurement can answer to an operator", () => {
    // Reported and reproduced as a dead end: a block naming an automated
    // capability while carrying nothing to measure was refused by
    // `repair-block` (which sent the operator to `resolve-block --force`) and
    // refused right back by `resolve-block` (because the capability was not
    // `operator`). Neither command was wrong; the block was. Classifying it
    // here, once, at the moment it is created, is what makes the contradiction
    // unrepresentable.
    for (const incomplete of [
      { ...block, criteria: [] },
      { ...block, measurement_stages: [] },
      { ...block, observed_through: undefined },
    ]) {
      const raised = activeBlocks(raiseBlock({ blocks: [] }, incomplete))[0]!;
      expect(raised.corrective_capability).toBe("operator");
      expect(raised.unbindable).toBeTruthy();
      expect(authorizedCorrective({ blocks: [raised] }, "b1", "restore_rows")).toBe(false);
    }
  });

  it("leaves a block a repair CAN clear with its declared capability", () => {
    const raised = activeBlocks(raiseBlock({ blocks: [] }, block))[0]!;
    expect(raised.corrective_capability).toBe("restore_rows");
    expect(raised.unbindable).toBeUndefined();
  });

  it("runs again once cleared, and keeps the block in history", () => {
    let state = raiseBlock({ blocks: [] }, block);
    state = clearBlock(state, "b1", "operator", "restored from backup");
    expect(() => assertRunnable(state)).not.toThrow();
    expect(state.blocks[0].cleared_by).toBe("operator");
    expect(state.blocks[0].resolution).toBe("restored from backup");
  });

  it("refuses to clear a block with no recorded resolution", () => {
    // A block cleared with no decision is indistinguishable from one nobody
    // looked at.
    const state = raiseBlock({ blocks: [] }, block);
    expect(() => clearBlock(state, "b1", "operator", "   ")).toThrow(/resolution/);
  });

  it("does not raise a block for an outcome that only pauses", () => {
    expect(activeBlocks(raiseBlock({ blocks: [] }, { ...block, id: "b2", outcome: "unmet" }))).toHaveLength(0);
  });

  it("blocks for every outcome whose policy says block", () => {
    for (const outcome of ["regressed", "partially_improved_with_regression",
      "undeclared_write", "undeclared_read", "requires_reconciliation", "operator_required"] as const) {
      expect(activeBlocks(raiseBlock({ blocks: [] }, { ...block, outcome })), outcome).toHaveLength(1);
    }
  });
});

describe("a blocked workspace refuses to run", () => {
  it("stops runFlow before any unit is scheduled", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const { WorkflowDef } = await import("../src/lib/schema.js");
    const { runFlow } = await import("../src/lib/workflow/engine.js");
    const { initFlowState, saveFlowState } = await import("../src/lib/workflow/state.js");
    const { DryRunRuntime } = await import("../src/lib/workflow/runtimes/dry-run.js");

    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-blocked-"));
    try {
      const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "x" }] });
      const state = await initFlowState(workflow, ws);
      await saveFlowState(ws, raiseBlock(state, block));
      await expect(runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() }))
        .rejects.toThrow(BlockedWorkspaceError);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

/** What a block is bound to at the moment it is raised.
 *
 * Both of these fail OPEN if they are got wrong, which is the dangerous
 * direction: the block still appears, still stops the run, and still looks
 * clearable — but what it would accept as proof is weaker than what the unit
 * actually promised. */
describe("binding a block to its contract", () => {
  const criterion = (
    operator: "at_least" | "at_most", target: number, tolerance = 0,
  ) => ({
    kind: "metric" as const, metric: "quality", scope_key: "", operator, target, tolerance,
    direction: operator === "at_least" ? "maximize" as const : "minimize" as const,
  });

  it("keeps two constraints on one metric as two constraints", async () => {
    // Deduplicating by metric and scope collapsed `>= 0.8` and `<= 0.95` into
    // whichever was compiled first, so half of what the unit promised silently
    // stopped being part of what the block requires.
    const { blockClearance } = await import("../src/lib/workflow/blocks.js");
    const raised = activeBlocks(raiseBlock({ blocks: [] }, {
      ...block, criteria: [criterion("at_least", 0.8), criterion("at_most", 0.95)],
      before: { "quality ": 0.9 }, after: { "quality ": 0.5 },
      measured_by: { "quality ": "a".repeat(64) },
    }))[0]!;
    expect(raised.criteria).toHaveLength(2);

    const observed = (value: number) => [{
      metric: "quality", scope_key: "", value, sequence: 1,
      evaluator_digest: "a".repeat(64),
    }];
    // Satisfies the lower bound and breaks the upper one. With one criterion
    // recorded this cleared.
    expect(blockClearance(raised, observed(0.99)).cleared).toBe(false);
    expect(blockClearance(raised, observed(0.7)).cleared).toBe(false);
    expect(blockClearance(raised, observed(0.9)).cleared).toBe(true);
  });

  it("keeps the same bound at two different tolerances", async () => {
    const raised = activeBlocks(raiseBlock({ blocks: [] }, {
      ...block, criteria: [criterion("at_least", 0.8, 0), criterion("at_least", 0.8, 0.1)],
      before: { "quality ": 0.9 }, after: { "quality ": 0.5 },
    }))[0]!;
    expect(raised.criteria).toHaveLength(2);
  });

});
