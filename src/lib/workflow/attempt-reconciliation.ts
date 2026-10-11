import crypto from "node:crypto";
import { z } from "zod";
import { loadFlowState, saveFlowState, appendEvent, type FlowState } from "./state.js";
import { acquireFlowLock, releaseFlowLock } from "./lock.js";
import { appendTransition, readJournal, summarizeAttemptJournal, RUNNER_ID } from "./attempts.js";
import { activeBlocks, clearBlock, reconcileBlockId, OPERATOR_CAPABILITY } from "./blocks.js";
import { readLease, releaseLease } from "./leases.js";
import { assertFileFlowExecution } from "./flow-context.js";
import { acceptedSnapshotDigest } from "./accepted-snapshot.js";

export { reconcileBlockId } from "./blocks.js";

/** Explicit operator attestation that one uncertain local attempt applied
 * nothing, made AFTER inspecting it — the local counterpart of remote
 * submission reconciliation.
 *
 * A dispatched attempt whose worker vanished is uncertain by design: no local
 * state proves its effects did not land. Recovery therefore stops on it. This
 * records the operator's decision as the journal's own `reconciled` transition,
 * which is what recovery reads; clearing only the block left the attempt
 * uncertain, so the next run raised the same block again.
 *
 * It does not certify artifacts, approve output, or override a gate. The unit
 * stays pending and reruns as a new, counted attempt under its validators. */
export async function reconcileAttempt(
  workspaceDir: string, unitKey: string, invocationId: string, reason: string,
): Promise<FlowState> {
  assertFileFlowExecution(workspaceDir);
  z.string().trim().min(1).parse(reason);
  const reasonDigest = crypto.createHash("sha256").update(reason).digest("hex");
  const detail = `operator attested not applied; reason sha256:${reasonDigest}`;
  const lock = await acquireFlowLock(workspaceDir, "attempt-reconciliation");
  try {
    const state = await loadFlowState(workspaceDir);
    if (!state) throw new Error("No flow state found");
    if (state.status === "running") throw new Error("Recover or stop the coordinator before attempt reconciliation");
    const unit = state.units[unitKey];
    if (!unit) throw new Error(`Unknown unit ${unitKey}`);

    const journal = await readJournal(workspaceDir, unitKey);
    const mine = journal.filter((entry) => entry.invocation_id === invocationId);
    const last = mine[mine.length - 1];
    // A replay of the same decision completes whatever a crash left undone.
    // The journal entry alone is not the reconciliation: the block and the
    // unit's outcome are cleared below, and a process lost between the two
    // left the block standing while the replay reported success.
    const replay = last?.to === "reconciled";
    if (replay && last.detail !== detail) throw new Error(`Attempt ${invocationId} was already reconciled with a different decision`);
    if (!replay) {
      const uncertain = summarizeAttemptJournal(journal).uncertain.find((entry) => entry.invocation_id === invocationId);
      if (!uncertain) throw new Error(`${invocationId} is not an uncertain attempt of ${unitKey}; inspect \`malaclaw flow status\``);
      // Recorded evidence outranks an attestation. Effects that landed need
      // inspecting for what they changed, not a statement that none did.
      if (mine.some((entry) => entry.to === "applied" || entry.applied_effects.length > 0)) {
        const stage = /^(.+?)-r\d+-/.exec(unitKey)?.[1] ?? unitKey.split(/[.[]/)[0];
        throw new Error(`Attempt ${invocationId} recorded applied effects; it cannot be reconciled as not applied. ` +
          `Inspect what it changed, then run \`malaclaw flow reopen ${stage}\` to redo the stage from a known state`);
      }
      const lease = await readLease(workspaceDir, unitKey);
      if (lease && Date.parse(lease.lease_expires_at) > Date.now()) {
        throw new Error(`A live lease still holds ${unitKey}; run \`malaclaw flow recover-orphan --yes\` once no worker remains`);
      }
      await appendTransition(workspaceDir, {
        invocation_id: invocationId, idempotency_key: uncertain.idempotency_key, unit_key: unitKey,
        to: "reconciled", at: new Date().toISOString(),
        intended_effects: uncertain.intended_effects, applied_effects: [], detail, runner_id: RUNNER_ID,
      });
    }
    let next = state;
    const blockId = reconcileBlockId(unitKey, invocationId);
    if (activeBlocks(next).some((block) => block.id === blockId)) {
      next = clearBlock(next, blockId, OPERATOR_CAPABILITY, detail);
    }
    const settled = next.units[unitKey]!;
    if (settled.contractOutcome === "requires_reconciliation") {
      delete settled.contractOutcome;
      delete settled.executionOutcome;
      delete settled.lastError;
    }
    await saveFlowState(workspaceDir, next);
    await appendEvent(workspaceDir, { type: "attempt_reconciled", key: unitKey, invocation: invocationId, outcome: "not_applied" });
    return next;
  } finally { await releaseFlowLock(workspaceDir, lock); }
}

/** Bring the journal up to flow state, which is the authority on completion.
 *
 * A unit's outcome is saved before its attempt is journaled `committed`. A
 * process lost between the two leaves a finished unit whose attempt still
 * reads as open, still holds its lease, and would block any later attempt on
 * that unit as uncertain. Only the invocation flow state recorded is settled;
 * nothing is inferred about any other attempt. */
export async function settleRecordedCompletions(workspaceDir: string, state: FlowState): Promise<string[]> {
  const settled: string[] = [];
  for (const [unitKey, unit] of Object.entries(state.units)) {
    if (unit.status !== "succeeded" || !unit.invocationId) continue;
    const mine = (await readJournal(workspaceDir, unitKey)).filter((entry) => entry.invocation_id === unit.invocationId);
    const last = mine[mine.length - 1];
    if (last && last.to !== "committed" && last.to !== "reconciled") {
      await appendTransition(workspaceDir, {
        invocation_id: unit.invocationId, idempotency_key: last.idempotency_key, unit_key: unitKey,
        to: "committed", at: new Date().toISOString(), intended_effects: last.intended_effects,
        applied_effects: unit.committedEffects ?? [], detail: "completion recovered from flow state", runner_id: RUNNER_ID,
      });
      settled.push(unitKey);
    }
    const lease = await readLease(workspaceDir, unitKey);
    if (lease && lease.invocation_id === unit.invocationId) await releaseLease(workspaceDir, unitKey, lease.token);
  }
  return settled;
}

/** Record a commit that startup recovery found complete as the attempt's own
 * `applied` transition. Idempotent: an attempt already journaled at or past
 * `applied` is left alone, and one the journal never saw cannot be keyed. */
export async function journalRecoveredApplication(
  workspaceDir: string, unitKey: string, invocationId: string, planned: string[],
  snapshotReads?: readonly string[],
): Promise<void> {
  const mine = (await readJournal(workspaceDir, unitKey)).filter((entry) => entry.invocation_id === invocationId);
  const last = mine[mine.length - 1];
  if (!last || mine.some((entry) => ["applied", "measured", "committed", "reconciled"].includes(entry.to))) return;
  await appendTransition(workspaceDir, {
    invocation_id: invocationId, idempotency_key: last.idempotency_key, unit_key: unitKey,
    to: "applied", at: new Date().toISOString(), intended_effects: last.intended_effects,
    applied_effects: [...planned].sort(), detail: "commit finished by startup recovery", runner_id: RUNNER_ID,
    // Recorded after the commit is finished, as the transaction would have.
    ...(snapshotReads ? { accepted_digest: await acceptedSnapshotDigest(workspaceDir, snapshotReads, planned) } : {}),
  });
}
