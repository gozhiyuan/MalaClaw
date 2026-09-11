import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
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
  /** Identity of this checkpoint build. Two index files with the same content
   * are not the same checkpoint, and a resume has to be able to say which one
   * it is reading — a timestamp alone ties. */
  invocation_id: z.string().min(1),
  entries: z.array(CheckpointEntry).default([]),
  /** Attempts that stopped without completing: paused for quota, cancelled,
   * or lost to a crash. Kept apart from `entries`, which is the set of
   * finished units a fork may carry — an unfinished unit's artifacts are not
   * something to hand to a new workspace. Recovery reads these to decide
   * whether the next run resumes an attempt or starts one. */
  interrupted: z.array(z.object({
    unitKey: z.string().min(1),
    invocation_id: z.string().min(1),
    input_digest: z.string().min(1),
    idempotency_key: z.string().min(1).optional(),
    at: z.string().datetime(),
  }).strict()).default([]),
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

/** Which fan-out children of this unit finished, so a partial fan-out resumes
 * only what is incomplete rather than re-running items already paid for.
 *
 * Children are keyed `stage.step[item]` — the separator is the dot. Matching
 * `stage-` instead found nothing a real run produces, so every fan-out looked
 * complete. */
function fanoutProgressFor(unitKey: string, state: FlowState): Record<string, "pending" | "succeeded" | "failed"> {
  const progress: Record<string, "pending" | "succeeded" | "failed"> = {};
  for (const [key, child] of Object.entries(state.units)) {
    if (key === unitKey || !key.startsWith(`${unitKey}.`)) continue;
    progress[key] = child.status === "succeeded" ? "succeeded"
      : child.status === "failed" ? "failed" : "pending";
  }
  return progress;
}

/** The part of a unit's runtime state a resume has to carry forward.
 *
 * Deliberately small and declared: enough to continue the unit, never a dump
 * of engine internals a later version would have to keep honoring. */
function workerStateOf(unit: FlowState["units"][string]): Record<string, unknown> | undefined {
  const rounds = unit.rounds ?? 0;
  if (unit.attempts === 0 && rounds === 0 && !unit.invocationId) return undefined;
  return {
    attempts: unit.attempts,
    rounds,
    ...(unit.invocationId ? { invocation_id: unit.invocationId } : {}),
    ...(unit.actualModel ? { model: unit.actualModel } : {}),
    ...(unit.lastOutcome ? { last_outcome: unit.lastOutcome } : {}),
  };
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
      // Recovery data, populated rather than defaulted. A checkpoint carrying
      // only the old fields can say a unit finished but not what it finished
      // ON, under which definition, or what it had already committed — so a
      // resume cannot tell whether the ground moved underneath it.
      //
      // The digest is of the unit's INPUTS. An invocation id is random per
      // attempt: it identifies the attempt, and comparing two of them can only
      // ever say "a different attempt", never "different inputs".
      input_digest: unit.inputDigest,
      pin_digest: state.pinDigest,
      effect_journal: unit.committedEffects ?? [],
      fanout_progress: fanoutProgressFor(unitKey, state),
      // What a resumed attempt needs to rejoin work already paid for, rather
      // than reissuing it.
      worker_state: workerStateOf(unit),
      provider_continuation: unit.remoteJob?.jobId,
      // Allocated by the engine when the unit completed, so it is stable
      // across index builds. Numbering entries as they are emitted renumbered
      // every unit whenever the set of finished units changed.
      sequence: unit.completedSequence ?? 0,
    }));
  }

  const interrupted = Object.entries(state.units)
    .filter(([, unit]) => unit.status !== "succeeded" && unit.status !== "skipped"
      && unit.invocationId !== undefined && unit.inputDigest !== undefined)
    .map(([unitKey, unit]) => ({
      unitKey,
      invocation_id: unit.invocationId!,
      input_digest: unit.inputDigest!,
      ...(unit.idempotencyKey ? { idempotency_key: unit.idempotencyKey } : {}),
      at: state.updatedAt ?? new Date().toISOString(),
    }))
    .sort((a, b) => a.unitKey.localeCompare(b.unitKey));

  return CheckpointIndex.parse({
    version: 1,
    generatedAt: new Date().toISOString(),
    workflowHash: state.workflowHash,
    invocation_id: crypto.randomUUID(),
    interrupted,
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

function indexPath(workspaceDir: string): string {
  return path.join(workspaceDir, ".malaclaw", "flow", "checkpoints", "index.json");
}

/** Persists the index so the NEXT process can read it.
 *
 * Built only in memory, it could describe a fork but could tell a resume
 * nothing: the decision to continue an attempt or start a new one has to
 * survive the process that made the attempt. */
export async function writeCheckpointIndex(
  workspaceDir: string, workflow: WorkflowDef, state: FlowState,
): Promise<CheckpointIndex> {
  const index = buildCheckpointIndex(workflow, state);
  const target = indexPath(workspaceDir);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(index, null, 2)}\n`, "utf-8");
  return index;
}

export async function readCheckpointIndex(workspaceDir: string): Promise<CheckpointIndex | null> {
  const target = indexPath(workspaceDir);
  let raw: string;
  try {
    raw = await fs.readFile(target, "utf-8");
  } catch (error) {
    // Absent means no checkpoint yet. Unreadable means we do not know, and
    // reporting that as "no checkpoint" is how a resume restarts work that had
    // already been paid for.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read the checkpoint index ${target}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  return CheckpointIndex.parse(JSON.parse(raw));
}
