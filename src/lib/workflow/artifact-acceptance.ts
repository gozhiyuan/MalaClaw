import { matchesEnvelope } from "../schema.js";
import { snapshotGrantMatches } from "./artifact-snapshot.js";
import { ArtifactRevisions } from "./artifact-revisions.js";
import { assertAttemptFence, DurableAttempt, type AttemptTicket } from "./transactional-attempts.js";
import { Lease } from "./leases.js";
import { AttemptTransition } from "./attempts.js";
import { canonicalJson } from "./canonical.js";
import type { ExecutionStore } from "./execution-store.js";
import type { EffectUnit } from "./task-workspace.js";
import { ArtifactChange, ArtifactReceipt } from "./artifact-receipt.js";
export { ArtifactChange, ArtifactReceipt } from "./artifact-receipt.js";

/** Accept declared artifact effects, NOT the intellectual objective or unit.
 * The contract service must run its validators before calling this boundary;
 * post-effect measurements/verification still decide contractOutcome. */
export class ArtifactAcceptance {
  constructor(private readonly store: ExecutionStore, private readonly revisions: ArtifactRevisions,
    private readonly now: () => number) {}

  async accept(inputTicket: AttemptTicket, inputChanges: ArtifactChange[], grant: EffectUnit): Promise<ArtifactReceipt> {
    const ticket = { attempt: DurableAttempt.parse(inputTicket.attempt), lease: Lease.parse(inputTicket.lease) };
    const changes = inputChanges.map(change => ArtifactChange.parse(change)).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    if (grant.unitKey !== ticket.attempt.unit_key) throw new Error("Artifact grant belongs to another unit");
    if (ticket.attempt.artifact_snapshot && !snapshotGrantMatches(ticket.attempt.artifact_snapshot, grant))
      throw new Error("Artifact grant differs from the captured attempt snapshot");
    const paths = new Set<string>();
    for (const change of changes) {
      if (paths.has(change.path)) throw new Error("Duplicate artifact change");
      paths.add(change.path);
      if (!grant.writes.includes(change.path) && !grant.owns.some(pattern => matchesEnvelope(pattern, change.path)))
        throw new Error(`Undeclared artifact change: ${change.path}`);
    }
    const receiptFor = (value: unknown): ArtifactReceipt => {
      const receipt = ArtifactReceipt.parse(value);
      if (receipt.invocation_id !== ticket.attempt.invocation_id || receipt.unit_key !== ticket.attempt.unit_key
        || receipt.input_revision !== ticket.attempt.input_revision || receipt.input_digest !== ticket.attempt.input_digest
        || receipt.artifact_input_digest !== ticket.attempt.artifact_snapshot?.digest
        || canonicalJson(receipt.changes) !== canonicalJson(changes))
        throw new Error("Acceptance receipt conflicts with the submitted attempt or effects");
      return receipt;
    };
    const existing = this.store.transaction(tx => tx.get("acceptance_receipts", ticket.attempt.invocation_id));
    // Lost acknowledgement is answered from the durable receipt, not by
    // rerunning the worker or reaccepting its effects under an expired lease.
    if (existing.value !== null) return receiptFor(existing.value);
    for (const change of changes) if (change.blob) await this.revisions.read(change.blob);
    return this.store.transaction(tx => {
      const previous = tx.get("acceptance_receipts", ticket.attempt.invocation_id);
      if (previous.value !== null) return receiptFor(previous.value);
      const now = this.now();
      const attempt = assertAttemptFence(tx, ticket, now);
      if (attempt.status !== "dispatched") throw new Error("Artifact acceptance requires a dispatched attempt");
      const receipt = ArtifactReceipt.parse({ invocation_id: attempt.invocation_id, unit_key: attempt.unit_key,
        input_revision: attempt.input_revision, input_digest: attempt.input_digest, changes,
        ...(attempt.artifact_snapshot ? { artifact_input_digest: attempt.artifact_snapshot.digest } : {}),
        accepted_at: new Date(now).toISOString() });
      for (const change of changes) tx.put("artifact_refs", change.path, change.previous_revision,
        change.blob === null ? null : { ...change.blob, invocation_id: attempt.invocation_id });
      tx.put("acceptance_receipts", attempt.invocation_id, previous.revision, receipt);
      const record = tx.get("attempts", attempt.invocation_id);
      tx.put("attempts", attempt.invocation_id, record.revision, { ...attempt, status: "artifacts_accepted" });
      tx.append("attempt_transitions", attempt.unit_key, AttemptTransition.parse({
        invocation_id: attempt.invocation_id, unit_key: attempt.unit_key, idempotency_key: attempt.idempotency_key,
        to: "applied", at: receipt.accepted_at, applied_effects: changes.map(change => change.path),
      }));
      tx.append("events", "run", { type: "artifacts_accepted", invocation_id: attempt.invocation_id, paths: changes.map(change => change.path) });
      return receipt;
    });
  }
}
