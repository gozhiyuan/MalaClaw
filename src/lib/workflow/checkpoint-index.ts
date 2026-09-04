import { z } from "zod";
import type { WorkflowDef, WorkflowStage } from "../schema.js";
import type { FlowState } from "./state.js";

/**
 * A precise, bounded description of what a run has completed.
 *
 * Fork needs to answer "which artifacts must the new workspace start with?"
 * Copying the whole directory is both unbounded and imprecise — it would drag
 * in scratch files, node_modules, and the parent's own flow state. Instead the
 * index derives the answer from the workflow's DECLARED contracts: the outputs
 * of units that are preserved, plus the workflow's external inputs.
 */

export const CheckpointEntry = z.object({
  unitKey: z.string().min(1),
  stageId: z.string().min(1),
  status: z.string(),
  /** Concrete declared outputs (globs and unresolved templates excluded). */
  outputs: z.array(z.string()).default([]),
  actualRuntime: z.string().optional(),
  actualModel: z.string().optional(),
  /** What the unit ran against. A checkpoint without it can say a unit
   * finished but not what it finished ON, so a resume cannot tell whether the
   * inputs have moved underneath it. */
  input_digest: z.string().optional(),
  /** The run definition in force. Resuming a checkpoint taken under a
   * different pin mixes two runs in one measurement series. */
  pin_digest: z.string().optional(),
  /** Opaque worker state a runtime asked to have preserved, so a resumed unit
   * continues rather than restarting. */
  worker_state: z.unknown().optional(),
  /** A provider-side handle — a job id, a stream cursor — that lets a resumed
   * attempt rejoin work already paid for instead of reissuing it. */
  provider_continuation: z.string().optional(),
  /** Which fan-out items finished, so a partial fan-out resumes only what is
   * incomplete. */
  fanout_progress: z.record(z.enum(["pending", "succeeded", "failed"])).default({}),
  /** Effects already committed at this checkpoint, so recovery knows what
   * landed without re-deriving it from the filesystem. */
  effect_journal: z.array(z.string().min(1)).default([]),
  /** Engine-allocated ordering. Two checkpoints for one unit are ordered by
   * this, never by a timestamp that two writers can tie on. */
  sequence: z.number().int().nonnegative().default(0),
}).strict();
export type CheckpointEntry = z.infer<typeof CheckpointEntry>;

export const CheckpointIndex = z.object({
  version: z.literal(1),
  generatedAt: z.string().datetime(),
  workflowHash: z.string(),
  entries: z.array(CheckpointEntry).default([]),
}).strict();
export type CheckpointIndex = z.infer<typeof CheckpointIndex>;

function isConcrete(path: string): boolean {
  return !path.includes("*") && !path.includes("{{");
}

/** Every declared output of a stage, including foreach steps and loop children. */
function declaredOutputs(stage: WorkflowStage): string[] {
  if ("steps" in stage) return stage.steps.flatMap((step) => step.outputs);
  if ("stages" in stage) return stage.stages.flatMap(declaredOutputs);
  return stage.outputs;
}

/** Top-level stage a unit key belongs to. Unit keys are `stage`,
 *  `stage.step[item]`, or `stage-rN-child`. */
export function stageIdOf(unitKey: string): string {
  const dot = unitKey.indexOf(".");
  const dash = unitKey.indexOf("-r");
  const cut = [dot, dash].filter((i) => i > 0).sort((a, b) => a - b)[0];
  return cut === undefined ? unitKey : unitKey.slice(0, cut);
}

export function buildCheckpointIndex(workflow: WorkflowDef, state: FlowState): CheckpointIndex {
  const outputsByStage = new Map(workflow.stages.map((stage) => [stage.id, declaredOutputs(stage)]));

  const entries: CheckpointEntry[] = [];
  for (const [unitKey, unit] of Object.entries(state.units)) {
    if (unit.status !== "succeeded" && unit.status !== "skipped") continue;
    const stageId = stageIdOf(unitKey);
    entries.push(CheckpointEntry.parse({
      unitKey,
      stageId,
      status: unit.status,
      // Foreach templates are resolved per item, so a stage's declared outputs
      // are a superset; the copier tolerates absent paths.
      outputs: (outputsByStage.get(stageId) ?? []).filter(isConcrete),
      actualRuntime: unit.actualRuntime,
      actualModel: unit.actualModel,
    }));
  }

  return CheckpointIndex.parse({
    version: 1,
    generatedAt: new Date().toISOString(),
    workflowHash: state.workflowHash,
    entries: entries.sort((a, b) => a.unitKey.localeCompare(b.unitKey)),
  });
}

export type StagePartition = {
  /** Stages before the fork point: their state and artifacts carry over. */
  preserved: string[];
  /** The fork stage and everything after it: reset to pending in the fork. */
  reset: string[];
};

/**
 * Split the workflow at a stage.
 *
 * Deliberately the same "index in `workflow.stages`" rule `reopen` uses, so a
 * fork from stage X reproduces exactly the unit set a reopen from X would
 * re-run — only in a different workspace.
 */
export function partitionAtStage(workflow: WorkflowDef, stageId: string): StagePartition {
  const start = workflow.stages.findIndex((stage) => stage.id === stageId);
  if (start === -1) throw new Error(`Unknown top-level stage "${stageId}".`);
  return {
    preserved: workflow.stages.slice(0, start).map((stage) => stage.id),
    reset: workflow.stages.slice(start).map((stage) => stage.id),
  };
}

/** Concrete artifact paths a fork must carry to run from `stageId` onward. */
export function artifactsToCarry(
  workflow: WorkflowDef,
  index: CheckpointIndex,
  partition: StagePartition,
): string[] {
  const preserved = new Set(partition.preserved);
  const paths = new Set<string>(workflow.external_inputs.filter(isConcrete));
  for (const entry of index.entries) {
    if (!preserved.has(entry.stageId)) continue;
    for (const output of entry.outputs) paths.add(output);
  }
  return [...paths].sort();
}
