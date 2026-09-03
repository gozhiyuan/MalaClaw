import path from "node:path";
import crypto from "node:crypto";
import { isMetricCriterion, type Criterion, type MetricCriterion, type MustImprove } from "../schema.js";
import type { StageRunResult, WorkerRuntime } from "./runtimes/base.js";
import { evaluateContract } from "./acceptance.js";
import { appendTransition, claimIdempotencyKey, idempotencyKey } from "./attempts.js";
import { raiseBlock, type Block } from "./blocks.js";
import { commitEffects, diffTaskWorkspace, validateDiff } from "./effects.js";
import { acquireLease, assertLeaseHeld, releaseLease, startHeartbeat } from "./leases.js";
import { ingestEnvelope } from "./measurements.js";
import { bindBefore, bindFrom, resolveBinding, snapshotKey, type ObservationBinding } from "./observations.js";
import { executionAction, type ContractOutcome, type ExecutionOutcome } from "./outcomes.js";
import { isRepeatedStrategy, objectiveKey, recordAttempt, strategyFingerprint, type StagnationState } from "./stagnation.js";
import { createTaskWorkspace, destroyTaskWorkspace, type TaskWorkspace } from "./task-workspace.js";

export type ContractUnit = {
  unitKey: string;
  reads: string[];
  writes: string[];
  owns: string[];
  outputs: string[];
  acceptance: Criterion[];
  must_preserve: MetricCriterion[];
  must_improve: MustImprove[];
  /** Measurement units to run before this unit's contract is judged. */
  evaluate_with: Array<{
    unitKey: string;
    reads: string[];
    outputs: string[];
    envelopePath: string;
    writes_observations: string[];
    run: (workspace: TaskWorkspace) => Promise<StageRunResult>;
  }>;
  /** Runs the unit's own work inside its task workspace. */
  run: (workspace: TaskWorkspace) => Promise<StageRunResult>;
};

export type CycleResult = {
  executionOutcome: ExecutionOutcome;
  contractOutcome: ContractOutcome;
  progress: StagnationState;
  block?: Block;
  committed: string[];
};

/** Only what actually happened. A worker outcome is not a claim about quality,
 * and a unit that ran perfectly while its gate stayed shut is `completed` on
 * this axis and unmet on the other. */
function toExecutionOutcome(result: StageRunResult): ExecutionOutcome {
  if (result.outcome === "success") return "completed";
  if (result.outcome === "timeout") return "timeout";
  if (result.outcome === "cancelled") return "cancelled";
  if (result.outcome === "rate_limited") return "quota_exhausted";
  return "failed";
}

/** The transactional contract cycle for one unit.
 *
 * The order matters and is the point: the before state is bound BEFORE the
 * mutation runs, effects are validated before they are committed, measurements
 * run against the post-mutation state in their own isolated workspaces, and the
 * contract is judged on exactly the records that measurement produced. Nothing
 * here infers success from a file having changed. */
export async function runContractCycle(
  workspaceDir: string, storePath: string, unit: ContractUnit,
  context: {
    invocationId: string;
    snapshotId: string;
    owner: string;
    attempts: number;
    progress: StagnationState;
    /** Digests the domain layer expects this unit's measurements to produce. */
    expectations: Array<{ metric: string; scope_key: string; input_digest: string; evaluator_digest: string }>;
    templateId: string;
    effectId: string;
    leaseTtlMs?: number;
  },
): Promise<CycleResult> {
  const metricAcceptance = unit.acceptance.filter(isMetricCriterion);
  const objectives = metricAcceptance.map((criterion) =>
    objectiveKey(criterion, [], unit.writes));

  // A strategy already tried against an unchanged objective will not do
  // something different this time; running it again spends a round to learn
  // what the journal already recorded.
  for (const objective of objectives) {
    const fingerprint = strategyFingerprint(objective, context.templateId, context.effectId);
    if (isRepeatedStrategy(context.progress, objective, fingerprint)) {
      return {
        executionOutcome: "completed", contractOutcome: "repeated_strategy",
        progress: context.progress, committed: [],
      };
    }
  }

  // BEFORE the mutation. Binding afterwards would compare the post-mutation
  // state against itself.
  const before = await bindBefore(workspaceDir, storePath, context.expectations);

  const key = idempotencyKey(unit.unitKey, objectives.join(","), context.effectId, context.snapshotId);
  if (await claimIdempotencyKey(workspaceDir, key, context.invocationId) === "already_claimed") {
    return {
      executionOutcome: "completed", contractOutcome: "requires_reconciliation",
      progress: context.progress, committed: [],
    };
  }

  const journal = (to: Parameters<typeof appendTransition>[1]["to"], extra: Record<string, unknown> = {}) =>
    appendTransition(workspaceDir, {
      invocation_id: context.invocationId, idempotency_key: key, unit_key: unit.unitKey,
      to, at: new Date().toISOString(), intended_effects: unit.writes, applied_effects: [], ...extra,
    } as Parameters<typeof appendTransition>[1]);

  await journal("prepared", { observation_bindings: { before, after: [] } });

  const lease = await acquireLease(workspaceDir, unit.unitKey, context.owner,
    context.leaseTtlMs ?? 600_000, Date.now());
  if (lease.status !== "acquired") {
    return {
      executionOutcome: "failed", contractOutcome: "requires_reconciliation",
      progress: context.progress, committed: [],
    };
  }
  const token = lease.lease!.token;
  const stopHeartbeat = startHeartbeat(workspaceDir, unit.unitKey, token, 30_000);

  const workspace = await createTaskWorkspace(workspaceDir, unit, {
    invocationId: context.invocationId, snapshotId: context.snapshotId,
  });
  const measurementWorkspaces: TaskWorkspace[] = [];
  try {
    await journal("dispatched");
    const run = await unit.run(workspace);
    const executionOutcome = toExecutionOutcome(run);
    if (executionOutcome !== "completed") {
      await journal(executionOutcome === "cancelled" ? "cancelled" : "interrupted");
      return { executionOutcome, contractOutcome: "not_applicable", progress: context.progress, committed: [] };
    }

    const diff = await diffTaskWorkspace(workspace, unit);
    const violation = validateDiff(diff, unit);
    if (violation) {
      // Nothing is committed, including the valid half: an attempt that broke
      // its envelope has not earned any of its changes.
      await journal("failed", { detail: `${violation}: ${diff.undeclared.join(", ")}` });
      return {
        executionOutcome, contractOutcome: violation, progress: context.progress, committed: [],
        block: blockFor(unit, violation, before, new Map(), diff.undeclared, context),
      };
    }

    // The lease is checked immediately before anything lands. A slow worker
    // whose lease was taken must not commit on top of its successor.
    await assertLeaseHeld(workspaceDir, unit.unitKey, token);
    const committed = await commitEffects(workspaceDir, workspace, diff);
    await journal("applied", { applied_effects: committed });

    // Measurements run against the POST-mutation canonical state, each in its
    // own isolated workspace.
    const appended = [];
    const unavailable: string[] = [];
    const pending: string[] = [];
    for (const measurement of unit.evaluate_with) {
      const measureWorkspace = await createTaskWorkspace(workspaceDir, {
        unitKey: measurement.unitKey, reads: measurement.reads, writes: [],
        owns: [measurement.envelopePath],
      }, { invocationId: `${context.invocationId}-${measurement.unitKey}`, snapshotId: context.snapshotId });
      measurementWorkspaces.push(measureWorkspace);
      const measured = await measurement.run(measureWorkspace);
      if (measured.outcome !== "success") {
        unavailable.push(measurement.unitKey);
        continue;
      }
      const ingested = await ingestEnvelope(workspaceDir, storePath,
        path.join(measureWorkspace.root, measurement.envelopePath), measurement);
      appended.push(...ingested.appended);
      unavailable.push(...ingested.unavailable);
      pending.push(...ingested.deferred);
    }
    const after = bindFrom(appended);
    await journal("measured", { applied_effects: committed, observation_bindings: { before, after } });

    // Judged on exactly those records, resolved by id — never a re-query that
    // could pick up an unrelated newer measurement.
    const beforeSnapshot = await snapshotOf(workspaceDir, storePath, before);
    const afterSnapshot = await snapshotOf(workspaceDir, storePath, after);
    const contractOutcome = evaluateContract({
      acceptance: unit.acceptance, must_improve: unit.must_improve, must_preserve: unit.must_preserve,
      before: beforeSnapshot, after: afterSnapshot, attempts: context.attempts,
      pending: pending.map((metric) => snapshotKey(metric, "")),
      unavailable: unavailable.map((metric) => snapshotKey(metric, "")),
    });

    let progress = context.progress;
    for (const [index, criterion] of metricAcceptance.entries()) {
      const objective = objectives[index]!;
      progress = recordAttempt(progress, objective,
        strategyFingerprint(objective, context.templateId, context.effectId), contractOutcome,
        beforeSnapshot.get(snapshotKey(criterion.metric, criterion.scope_key)) ?? 0,
        afterSnapshot.get(snapshotKey(criterion.metric, criterion.scope_key)) ?? 0).state;
    }

    await journal("committed", { applied_effects: committed, observation_bindings: { before, after } });
    return {
      executionOutcome, contractOutcome, progress, committed,
      block: blockFor(unit, contractOutcome, before, afterSnapshot, committed, context),
    };
  } finally {
    stopHeartbeat();
    await releaseLease(workspaceDir, unit.unitKey, token).catch(() => {});
    await destroyTaskWorkspace(workspace);
    for (const measureWorkspace of measurementWorkspaces) await destroyTaskWorkspace(measureWorkspace);
  }
}

async function snapshotOf(
  workspaceDir: string, storePath: string, bindings: ObservationBinding[],
): Promise<Map<string, number>> {
  const snapshot = new Map<string, number>();
  for (const binding of bindings) {
    const record = await resolveBinding(workspaceDir, storePath, binding);
    if (record) snapshot.set(snapshotKey(record.metric, record.scope_key), record.value);
  }
  return snapshot;
}

/** A block only for an outcome whose policy says so; `raiseBlock` is the single
 * authority on which those are. */
function blockFor(
  unit: ContractUnit, outcome: ContractOutcome,
  before: ObservationBinding[], after: Map<string, number>,
  changed: string[], context: { invocationId: string },
): Block | undefined {
  const candidate: Block = {
    id: `block-${context.invocationId}`,
    outcome, unit_key: unit.unitKey,
    objective: unit.acceptance.filter(isMetricCriterion)
      .map((criterion) => snapshotKey(criterion.metric, criterion.scope_key)).join(", ") || unit.unitKey,
    before: Object.fromEntries(before.map((binding) => [snapshotKey(binding.metric, binding.scope_key), 0])),
    after: Object.fromEntries(after),
    changed_files: changed,
    created_at: new Date().toISOString(),
    corrective_capability: `restore_${unit.unitKey}`,
  };
  return raiseBlock({ blocks: [] }, candidate).blocks[0];
}

export { crypto as _crypto };
