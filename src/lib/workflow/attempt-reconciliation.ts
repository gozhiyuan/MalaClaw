import crypto from "node:crypto";
import { z } from "zod";
import { loadFlowState, saveFlowState, appendEvent, type FlowState } from "./state.js";
import { acquireFlowLock, releaseFlowLock } from "./lock.js";
import { appendTransition, readJournal, summarizeAttemptJournal, RUNNER_ID } from "./attempts.js";
import { activeBlocks, clearBlock, reconcileBlockId, OPERATOR_CAPABILITY } from "./blocks.js";
import { readLease } from "./leases.js";
import { assertFileFlowExecution } from "./flow-context.js";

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
    if (last?.to === "reconciled") {
      if (last.detail !== detail) throw new Error(`Attempt ${invocationId} was already reconciled with a different decision`);
      return state;
    }
    const uncertain = summarizeAttemptJournal(journal).uncertain.find((entry) => entry.invocation_id === invocationId);
    if (!uncertain) throw new Error(`${invocationId} is not an uncertain attempt of ${unitKey}; inspect \`malaclaw flow status\``);
    // Recorded evidence outranks an attestation. Effects that landed need
    // inspecting for what they changed, not a statement that none did.
    if (mine.some((entry) => entry.to === "applied" || entry.applied_effects.length > 0)) {
      throw new Error(`Attempt ${invocationId} recorded applied effects; it cannot be reconciled as not applied`);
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
