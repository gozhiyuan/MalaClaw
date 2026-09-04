import path from "node:path";
import type { WorkflowDef } from "../schema.js";
import type { WorkerRuntime } from "./runtimes/base.js";
import { authorizedCorrective, activeBlocks, clearBlock, type Block } from "./blocks.js";
import { evaluateContract } from "./acceptance.js";
import { ingestEnvelope } from "./measurements.js";
import { snapshotKey } from "./observations.js";
import { loadFlowState, saveFlowState } from "./state.js";
import type { ContractOutcome } from "./outcomes.js";
import { createTaskWorkspace, destroyTaskWorkspace, newSnapshotId } from "./task-workspace.js";
import { diffTaskWorkspace, validateDiff, commitEffects } from "./effects.js";

export type RepairBlockOptions = {
  workspaceDir: string;
  blockId: string;
  capability: string;
  runtime: WorkerRuntime;
  workflow: WorkflowDef;
  /** The corrective unit to dispatch. Named by the caller, checked against the
   * block's declared capability before anything runs. */
  unit: {
    unitKey: string;
    reads: string[];
    writes: string[];
    owns: string[];
    outputs: string[];
    /** Where the corrective action writes its measurement envelope, relative
     * to its own task workspace. */
    envelopePath: string;
    writes_observations: string[];
    command?: { cmd: string; args: string[] };
  };
};

export type RepairBlockResult = {
  dispatched: boolean;
  remeasured: string[];
  cleared: boolean;
  outcome: ContractOutcome;
};

/** The corrective subflow.
 *
 * A block clears only when a FRESH measurement shows the protected criterion
 * satisfied again. The corrective action returning successfully is not
 * evidence: that is precisely the "the stage succeeded, the gate is still
 * failing" inference this whole design removes. */
export async function runFlowRepairBlock(opts: RepairBlockOptions): Promise<RepairBlockResult> {
  const state = await loadFlowState(opts.workspaceDir);
  if (!state) throw new Error(`no flow state in ${opts.workspaceDir}`);

  // Authorization precedes any dispatch. A block stands because the workspace
  // holds changes nobody kept; running the wrong capability would add more.
  if (!authorizedCorrective(state, opts.blockId, opts.capability)) {
    throw new Error(
      `capability ${opts.capability} is not the corrective action declared by block ${opts.blockId}`);
  }
  const block = activeBlocks(state).find((candidate) => candidate.id === opts.blockId)!;

  // The engine dictates where the measurement envelope goes, so the engine
  // accounts for it. Requiring every caller to remember to own a path the
  // engine chose would make an undeclared_write out of following instructions.
  const effectUnit = { ...opts.unit, owns: [...opts.unit.owns, opts.unit.envelopePath] };

  const workspace = await createTaskWorkspace(opts.workspaceDir, effectUnit, {
    invocationId: `repair-${opts.blockId}-${Date.now()}`, snapshotId: newSnapshotId(),
  });
  let dispatched = false;
  try {
    const run = await opts.runtime.runStage({
      workspaceDir: opts.workspaceDir, taskWorkspaceRoot: workspace.root,
      unitKey: opts.unit.unitKey, owner: opts.capability, instructions: "",
      outputs: opts.unit.outputs, command: opts.unit.command, timeoutMs: 600_000,
    });
    dispatched = true;
    if (run.outcome !== "success") {
      // An interruption is not a failed repair and must not clear anything.
      return { dispatched, remeasured: [], cleared: false, outcome: "measurement_failed" };
    }

    const diff = await diffTaskWorkspace(workspace, effectUnit);
    const violation = validateDiff(diff, effectUnit);
    if (violation) return { dispatched, remeasured: [], cleared: false, outcome: violation };
    await commitEffects(opts.workspaceDir, workspace, diff);

    const store = opts.workflow.observation_store;
    const ingested = await ingestEnvelope(opts.workspaceDir, store,
      path.join(workspace.root, opts.unit.envelopePath), opts.unit);

    // The fresh snapshot, from the records ingestion just wrote — never a
    // re-query, which could pick up a concurrent unit's measurement.
    const after = new Map(ingested.appended.map((record) =>
      [snapshotKey(record.metric, record.scope_key), record.value]));

    const criteria = protectedCriteria(block);
    const outcome = evaluateContract({
      acceptance: criteria, must_improve: [], must_preserve: criteria,
      before: new Map(Object.entries(block.before)), after,
      attempts: 1, pending: [],
      unavailable: ingested.unavailable.map((entry) => snapshotKey(entry.metric, entry.scope_key)),
    });

    const cleared = outcome === "accepted";
    if (cleared) {
      await saveFlowState(opts.workspaceDir,
        clearBlock(state, opts.blockId, opts.capability,
          `corrective action restored ${criteria.map((c) => c.metric).join(", ")}`));
    }
    return { dispatched, remeasured: [...after.keys()], cleared, outcome };
  } finally {
    await destroyTaskWorkspace(workspace);
  }
}

/** The criteria the block was raised on, reconstructed from its recorded
 * before-state: each protected metric must return to at least what it held. */
function protectedCriteria(block: Block) {
  return Object.entries(block.before).map(([key, value]) => {
    const [metric, ...scope] = key.split(" ");
    return {
      kind: "metric" as const, metric: metric!, scope_key: scope.join(" "),
      operator: "at_least" as const, target: value, tolerance: 0,
      direction: "maximize" as const,
    };
  });
}
