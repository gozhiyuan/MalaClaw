import type { WorkflowDef } from "../schema.js";
import type { WorkerRuntime } from "./runtimes/base.js";
import type { WorkflowCommand } from "../schema.js";
import {
  authorizedCorrective, activeBlocks, blockClearance, clearBlock, describeCriterion, type Block,
} from "./blocks.js";
import { readAllObservations, snapshotKey } from "./observations.js";
import { loadFlowState, saveFlowState } from "./state.js";
import type { ContractOutcome } from "./outcomes.js";
import {
  materializeCorrectiveDispatch, requiresMaterialization, runCorrectiveUnit,
  type RunFlowOptions, type WorkUnitSpec,
} from "./engine.js";

export type RepairBlockOptions = {
  workspaceDir: string;
  blockId: string;
  capability: string;
  /** Default runtime for the run. The corrective unit's own `runtime` and each
   * measurement stage's `runtime` still take precedence — resolved by the
   * engine, from the manifest, exactly as for any other unit. */
  runtime: WorkerRuntime;
  workflow: WorkflowDef;
  /** An operator's decision that a measurement from a REBUILT evaluator may
   * clear this block. Off by default: the block records which evaluator
   * produced the value it protects, and a number from a different one is not on
   * the same scale. Without this escape a block whose evaluator was legitimately
   * revised could never be cleared by any repair. */
  acceptRebasedEvaluator?: boolean;
  /** Rehearsal and operator runtime override, passed through unchanged so a
   * repair can be dry-run like any other work. */
  simulate?: boolean;
  explicitRuntimeId?: string;
  backoffMs?: number;
  pin?: RunFlowOptions["pin"];
  /** The corrective unit to dispatch, lifted from the workflow's tool catalog.
   * Named by the caller, checked against the block's declared capability before
   * anything runs. */
  unit: {
    unitKey: string;
    title?: string;
    owner?: string;
    reads: string[];
    writes: string[];
    owns: string[];
    inputs?: string[];
    optional_inputs?: string[];
    outputs: string[];
    command?: { cmd: string; args: string[] };
    tools?: string[];
    allowed_tools?: string[];
    /** Run before the repair's effects are committed, exactly as for any other
     * mutation. The corrective copy of the runner skipped these entirely, so a
     * repair could commit output the manifest's own validators would reject. */
    validators?: string[];
    validator_commands?: WorkflowCommand[];
    instructions?: string[];
    runtime?: string;
    model?: string;
  };
};

export type RepairBlockResult = {
  dispatched: boolean;
  remeasured: string[];
  cleared: boolean;
  outcome: ContractOutcome;
  /** Why it did not clear, when it did not. Reported rather than inferred: a
   * repair whose measurement never ran and one whose measurement disagreed are
   * different situations for whoever has to act next. */
  detail?: string;
};

/** The corrective subflow.
 *
 * Two rules, and nothing else of its own:
 *
 *   1. The repair runs as an ORDINARY unit — `runCorrectiveUnit` is the same
 *      pipeline every other unit takes, so it gets the domain materializer, the
 *      exact repair packet, the declared validators, the transaction, the lease,
 *      the idempotency claim, the full `prepared -> dispatched -> applied ->
 *      measured -> committed` journal, and the measurements its manifest
 *      declares, on their own runtimes, in their own task workspaces.
 *   2. The block clears only on FRESH evidence that satisfies the criteria the
 *      block actually recorded — `blockClearance`, shared with the operator
 *      path, never a local reconstruction of what the objective might have been.
 *
 * The corrective action returning successfully is not evidence for either. That
 * is precisely the "the stage succeeded, the gate is still failing" inference
 * this whole design removes. */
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

  // Refused BEFORE dispatch, not after. A block carrying no typed criteria or
  // no observation floor cannot be cleared by any measurement, so running a
  // repair against it would spend a model call, commit effects, and then have
  // to leave the block standing regardless. `blockClearance` names which it is.
  if (block.unbindable !== undefined) {
    // Should be unreachable: a block that measurement cannot answer is made
    // operator-owned when it is raised, and the authorization check above
    // already refused a capability that is not the one it names. Kept because
    // an older state file on disk predates that invariant, and the honest
    // response is the instruction that works rather than a dispatch that runs
    // a repair nothing can judge.
    throw new Error(
      `${block.unbindable}: ` +
      `\`malaclaw flow resolve-block ${opts.blockId} --force "<what you did>"\``);
  }

  const runOptions: RunFlowOptions = {
    workflow: opts.workflow, workspaceDir: opts.workspaceDir, runtime: opts.runtime,
    simulate: opts.simulate, explicitRuntimeId: opts.explicitRuntimeId,
    backoffMs: opts.backoffMs, pin: opts.pin, lockHolder: "repair-block",
  };

  // MATERIALIZED, when the capability's dispatch declares a materializer. The
  // tool catalog entry is an authority ceiling, not a work order: the domain
  // compiles the actual repair — its packet, its narrowed envelope, its exact
  // instructions — and dispatching the template instead runs a worker whose
  // inputs do not exist. Reproduced with a materializer that writes the repair
  // packet: `repair-block` never called it, and the worker exited non-zero on
  // the missing file.
  let spec = correctiveSpec(opts, block);
  let attemptRef: string | undefined;
  let claimedDirective: { objective: string; decision: string } | undefined;
  if (block.dispatch !== undefined) {
    const materialized = await materializeCorrectiveDispatch(runOptions, state, {
      stageId: block.dispatch.stage_id, actionId: block.dispatch.action_id,
      tool: block.dispatch.tool, findingIds: block.dispatch.finding_ids,
    });
    if (materialized.kind === "operator_required") {
      return {
        dispatched: false, remeasured: [], cleared: false, outcome: "operator_required",
        detail: materialized.question,
      };
    }
    if (materialized.kind === "rejected") {
      return {
        dispatched: false, remeasured: [], cleared: false, outcome: "unreachable",
        detail: materialized.message,
      };
    }
    // The materialized authority and inputs, under the corrective unit's own
    // key: the blocked unit's record is the history of the attempt that failed,
    // and overwriting it would erase what the block is evidence of.
    spec = { ...materialized.spec, key: opts.unit.unitKey, stageId: opts.unit.unitKey,
             evaluate_with: block.measurement_stages, measurement_scope_key: block.unit_key,
             acceptance: [], must_preserve: [], must_improve: [],
             instructions: [...materialized.spec.instructions, ...correctiveInstructions(block)] };
    attemptRef = materialized.attemptRef;
    claimedDirective = materialized.directive;
  } else if (requiresMaterialization(opts.workflow, opts.capability)) {
    // Fails closed. This capability is only ever dispatched with a compiled
    // instance, and the block does not say which one — so there is no honest
    // way to run it, and running the template would be the bug this refuses.
    return {
      dispatched: false, remeasured: [], cleared: false, outcome: "unreachable",
      detail: `block ${opts.blockId} records no dispatch identity, and ${opts.capability} is only ` +
        `run from a materialized instance; it cannot be repaired without one`,
    };
  }

  // Which repair attempt this is, derived from the store rather than invented.
  //
  // The unit's idempotency claim is content-addressed, so two dispatches with
  // the same inputs compute the same key and the second refuses itself as work
  // already done. A random marker would fix that and break something worse: a
  // crash-retry of ONE dispatch would also look like new work, which is exactly
  // the property the claim exists to provide. The observation store's high-water
  // mark is stable across a crash and moves whenever a repair actually got as
  // far as being measured, so it distinguishes the two cases correctly.
  const before = await readAllObservations(opts.workspaceDir, opts.workflow.observation_store);
  // The floor THIS attempt has to clear. The block's own floor separates
  // evidence from before the failure; this one additionally separates evidence
  // from before the repair, so a measurement that landed in between — a
  // scheduled re-measurement, another unit's evaluator, an operator running the
  // stage by hand — cannot be read as proof that this repair worked.
  const since = before.reduce((high, record) => Math.max(high, record.sequence), 0);
  const priorUnit = state.units[spec.key];
  if (claimedDirective !== undefined) {
    // Claimed during materialization, on the state we are about to run with, so
    // the directive is not offered again to a second corrective attempt.
    await saveFlowState(opts.workspaceDir, state);
  }
  state.units[spec.key] = {
    ...(priorUnit ?? {
      status: "pending", attempts: 0, rounds: 0, approvalGranted: false, budgetApproved: false,
      objectiveProgress: {}, observedUnavailable: [], observedPending: [], committedEffects: [],
    }),
    status: "pending", attempts: 0,
    rerunPass: `repair:${since}`,
  };
  delete state.units[spec.key]!.observedValues;
  const outcome = await runCorrectiveUnit(spec, runOptions, state);

  // Re-read: the unit pipeline saves state as it goes, and the copy in hand is
  // the one it mutated, not necessarily the one on disk.
  const after = await loadFlowState(opts.workspaceDir) ?? state;
  const unit = after.units[spec.key];
  // Opaque to the kernel and echoed back with the judgment. Without it the
  // domain cannot tell which attempt at this action it is being asked about.
  if (unit !== undefined && attemptRef !== undefined) unit.attemptRef = attemptRef;
  const dispatched = (unit?.attempts ?? 0) > 0;

  const observations = await readAllObservations(opts.workspaceDir, opts.workflow.observation_store);
  const remeasured = [...new Set(observations
    .filter((record) => record.sequence > since)
    .map((record) => snapshotKey(record.metric, record.scope_key)))];

  // A repair that did not RUN to completion cannot clear anything, whatever the
  // store happens to say. Some other unit's measurement landing between the
  // block and this attempt is not evidence that this attempt fixed anything —
  // and an interrupted repair leaves the workspace half-changed, which is the
  // very condition a block exists to hold.
  if (unit?.executionOutcome !== "completed") {
    return {
      dispatched, remeasured, cleared: false,
      outcome: unit?.contractOutcome ?? "requires_reconciliation",
      detail: unit?.lastError ?? `the corrective action ${outcome}`,
    };
  }

  const clearance = blockClearance(block, observations,
    { allowRebasedEvaluator: opts.acceptRebasedEvaluator, since });
  if (!clearance.cleared) {
    return { dispatched, remeasured, cleared: false, outcome: "unmet", detail: clearance.reason };
  }

  // Still the block's own criteria, quoted back into the record, so a later
  // reader sees what was actually required rather than that something passed.
  await saveFlowState(opts.workspaceDir, clearBlock(after, opts.blockId, opts.capability,
    `${opts.acceptRebasedEvaluator ? "with a rebased evaluator, " : ""}` +
    `corrective action ${opts.capability} restored ${block.criteria
      .map((criterion) => `${snapshotKey(criterion.metric, criterion.scope_key).trimEnd()} ` +
        `${describeCriterion(criterion)}`)
      .join(", ")}`));
  return { dispatched, remeasured, cleared: true, outcome: "accepted" };
}

/** What the worker is told about the block it is repairing.
 *
 * Appended to whatever the instance or the template already says, never in
 * place of it: the domain compiles the repair, and this adds the one thing only
 * the kernel knows — which block is standing and exactly what will be measured
 * to decide whether it still is. */
function correctiveInstructions(block: Block): string[] {
  return [
    `This is a corrective dispatch for block ${block.id} (${block.outcome}) on ${block.unit_key}.`,
    `Objective: ${block.objective}.`,
    `It clears only if a fresh measurement satisfies ${block.criteria
      .map((criterion) => `${snapshotKey(criterion.metric, criterion.scope_key).trimEnd()} ` +
        `${describeCriterion(criterion)}`)
      .join(", ")}.`,
    ...(block.measurement_stages.length > 0
      ? [`Those measurements are taken after your change by: ${block.measurement_stages.join(", ")}.`]
      : []),
    ...(block.changed_files.length > 0
      ? [`The attempt that raised it changed: ${block.changed_files.join(", ")}.`]
      : []),
  ];
}

/** The corrective unit, as an ordinary work unit.
 *
 * It declares no contract of its own. That is deliberate: the objective belongs
 * to the BLOCK, and `blockClearance` is the single judge of it. Giving the
 * corrective unit the same criteria as an acceptance contract puts two judges
 * on one question, and they do not agree — the unit's own unmet contract routes
 * to diagnosis, finds nothing declared to diagnose it, and raises a SECOND
 * block naming the objective the first one already names, once per repair
 * attempt.
 *
 * What the ordinary pipeline still supplies, and what the corrective copy did
 * not: the domain materializer, the exact repair packet, the declared
 * validators before commit, the transaction and lease, the idempotency claim,
 * the full journal through `measured`, and every measurement in
 * `evaluate_with` run as a unit in its own right. */
function correctiveSpec(opts: RepairBlockOptions, block: Block): WorkUnitSpec {
  return {
    key: opts.unit.unitKey,
    title: opts.unit.title ?? `repair ${block.unit_key}`,
    owner: opts.unit.owner ?? opts.capability,
    // A repair changes the workspace and may not grade itself: the schema
    // forbids a mutation from writing observations, so the metric's own
    // declared measurement stages are what say whether the block cleared.
    kind: "mutation",
    inputs: opts.unit.inputs ?? [],
    optional_inputs: opts.unit.optional_inputs ?? [],
    image_inputs: [],
    outputs: opts.unit.outputs,
    allow_unchanged_outputs: [],
    reads: opts.unit.reads,
    writes: opts.unit.writes,
    owns: opts.unit.owns,
    writes_observations: [],
    acceptance: [],
    must_preserve: [],
    must_improve: [],
    evaluate_with: block.measurement_stages,
    // The BLOCKED unit's key, so a measurement declared inside its loop round
    // resolves in that round rather than against this synthetic key.
    measurement_scope_key: block.unit_key,
    corrective_capability: block.corrective_capability,
    tools: opts.unit.tools ?? [],
    // Passed through as declared, for the engine to interpret. The corrective
    // copy of the runner applied its OWN reading of an empty grant before
    // reaching the runtime, so a corrective dispatch and an ordinary one could
    // hand the same capability different tools.
    allowed_tools: opts.unit.allowed_tools ?? [],
    instructions: [...(opts.unit.instructions ?? []), ...correctiveInstructions(block)],
    skills: [],
    validators: opts.unit.validators ?? [],
    validator_commands: opts.unit.validator_commands ?? [],
    command: opts.unit.command,
    runtime: opts.unit.runtime,
    model: opts.unit.model,
    enabled: true,
    skippable: false,
    stageId: opts.unit.unitKey,
  };
}
