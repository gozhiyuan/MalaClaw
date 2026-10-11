import { summarizeAttemptJournal, type AttemptTransition } from "./attempts.js";
import type { CheckpointIndex } from "./checkpoint-index.js";
import type { Lease } from "./leases.js";

export type AttemptRecoveryPlan = {
  action: "restart" | "resume" | "reconcile" | "finalize";
  invocationId?: string;
  detail?: string;
  /** For `finalize`: the interrupted attempt's own key and recorded effects. */
  idempotencyKey?: string;
  appliedEffects?: string[];
  /** For `finalize`: the accepted post-commit snapshot, if recorded. */
  acceptedDigest?: string;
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
  // An attempt journaled `applied` was validated and committed: its effects
  // are known, not uncertain. Interrupted before it was judged, it is finished
  // rather than rerun. Only when it is the sole abandoned attempt: anything
  // more tangled than that is an operator's to settle.
  const settledLast = abandoned.length === 1 ? abandoned[0]! : undefined;
  if (settledLast && (settledLast.to === "applied" || settledLast.to === "measured")) {
    const appliedEffects = [...new Set(journal
      .filter((entry) => entry.invocation_id === settledLast.invocation_id)
      .flatMap((entry) => entry.applied_effects))].sort();
    const acceptedDigest = journal.find((entry) =>
      entry.invocation_id === settledLast.invocation_id && entry.accepted_digest)?.accepted_digest;
    return { action: "finalize", invocationId: settledLast.invocation_id,
      idempotencyKey: settledLast.idempotency_key, appliedEffects, ...(acceptedDigest ? { acceptedDigest } : {}) };
  }
  if (abandoned.length > 0) {
    // Name an attempt an operator can actually settle: one that applied
    // nothing can be reconciled as such, and once it is, an applied attempt
    // left on its own is finished above. Naming the applied one instead asked
    // for an attestation the journal would refuse, with no other way out.
    const applied = new Set(journal.filter((entry) => entry.to === "applied" || entry.applied_effects.length > 0)
      .map((entry) => entry.invocation_id));
    const settleable = [...abandoned].reverse().find((entry) => !applied.has(entry.invocation_id));
    if (!settleable) {
      const invocationId = abandoned[abandoned.length - 1]!.invocation_id;
      return {
        action: "reconcile", invocationId,
        detail: `${unitKey} has ${abandoned.length} interrupted attempts that all applied effects; ` +
          "inspect what they changed, then reopen the stage to redo it from a known state",
      };
    }
    const invocationId = settleable.invocation_id;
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
