import { summarizeAttemptJournal, type AttemptTransition } from "./attempts.js";
import type { CheckpointIndex } from "./checkpoint-index.js";
import type { Lease } from "./leases.js";

export type AttemptRecoveryPlan = {
  action: "restart" | "resume" | "reconcile";
  invocationId?: string;
  detail?: string;
};

export type AttemptRecoverySnapshot = {
  unitKey: string;
  idempotencyKey: string;
  inputDigest: string;
  journal: readonly AttemptTransition[];
  lease: Lease | null;
  ownedInvocations: ReadonlySet<string>;
  checkpoint: CheckpointIndex | null;
  now: number;
};

/** Decide only; no I/O, clock reads, dispatch, or state mutation.
 * This preserves the conservative legacy protocol. A dispatched external
 * effect is not automatically replayable merely because its worker vanished.
 * Artifact-receipt reconciliation belongs to the acceptance service.
 */
export function decideAttemptRecovery(snapshot: AttemptRecoverySnapshot): AttemptRecoveryPlan {
  const { unitKey, idempotencyKey, inputDigest, journal, lease, ownedInvocations, checkpoint, now } = snapshot;
  const { uncertain } = summarizeAttemptJournal(journal);
  const liveElsewhere = lease !== null
    && Date.parse(lease.lease_expires_at) > now
    && (lease.invocation_id === undefined || !ownedInvocations.has(lease.invocation_id));
  // Never filter uncertain effects by input key: applied effects may have
  // changed those inputs and hence the key. Only this run's identities or a
  // live lease defer reconciliation. Lease acquisition still gates dispatch.
  const abandoned = uncertain.filter((entry) =>
    !ownedInvocations.has(entry.invocation_id) && !liveElsewhere);
  if (abandoned.length > 0) {
    const invocationId = abandoned[abandoned.length - 1]!.invocation_id;
    return {
      action: "reconcile", invocationId,
      detail: `${unitKey} has an unfinished attempt with uncertain effects (invocation ${invocationId})`,
    };
  }
  const byInvocation = new Map<string, string>();
  for (const entry of journal) {
    if (entry.idempotency_key === idempotencyKey) byInvocation.set(entry.invocation_id, entry.to);
  }
  const resumable = [...byInvocation.entries()]
    .filter(([, to]) => to !== "committed" && to !== "reconciled")
    .map(([invocation]) => invocation);
  if (resumable.length === 0) return { action: "restart" };
  const recorded = checkpoint?.interrupted.find((entry) => entry.unitKey === unitKey);
  if (recorded && recorded.input_digest !== inputDigest) return { action: "restart" };
  return {
    action: "resume",
    invocationId: recorded && resumable.includes(recorded.invocation_id)
      ? recorded.invocation_id : resumable[resumable.length - 1]!,
  };
}
