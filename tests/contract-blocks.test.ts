import { describe, it, expect } from "vitest";
import {
  raiseBlock, activeBlocks, assertRunnable, clearBlock,
  authorizedCorrective, BlockedWorkspaceError,
} from "../src/lib/workflow/blocks.js";

const block = {
  id: "b1", outcome: "regressed" as const, unit_key: "repair", objective: "obj1",
  before: { "row_validity ": 1 }, after: { "row_validity ": 0.8 },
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
