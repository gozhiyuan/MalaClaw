import crypto from "node:crypto";
import { z } from "zod";
import { Claim, AttemptTransition } from "./attempts.js";
import { Lease } from "./leases.js";
import { markBudgetDispatched } from "./durable-budgets.js";
import { ArtifactSnapshot, artifactSnapshotIsCurrent, advanceArtifactSnapshot, snapshotGrantMatches } from "./artifact-snapshot.js";
import { ArtifactReceipt } from "./artifact-receipt.js";
import { FlowControl, FlowState } from "./state.js";
import { assertAcceptedApprovalsCurrent } from "./accepted-approval-record.js";
import type { EffectUnit } from "./task-workspace.js";
import type { ExecutionStore, ExecutionTransaction } from "./execution-store.js";

const UnitInputs = z.object({ input_digest: z.string().min(1), artifact_snapshot: ArtifactSnapshot.optional() }).strict();
function assertOperatorAllowsDispatch(tx: ExecutionTransaction): void {
  const value = tx.get("controls", "operator").value;
  if (value !== null) {
    const control = FlowControl.parse(value);
    throw new AttemptProtocolError("operator_requested", `Operator requested ${control.action}; explicit resume is required before dispatch`);
  }
  const run = tx.get("runs", "flow");
  if (run.value !== null) {
    const state = FlowState.parse(run.value);
    if (state.generation !== run.revision) throw new Error("Run generation is corrupt; dispatch refused");
    assertAcceptedApprovalsCurrent(tx, state);
    if (state.pendingApprovals.length || ["paused_for_approval", "paused_by_operator", "paused_blocker", "cancelled", "failed", "completed"].includes(state.status))
      throw new AttemptProtocolError("operator_requested", "Run is stopped or awaiting review; resolve the durable gate before dispatch");
  }
}
export const DurableAttempt = z.object({
  invocation_id: z.string().min(1), unit_key: z.string().min(1),
  idempotency_key: z.string().min(1), input_revision: z.number().int().positive(),
  input_digest: z.string().min(1),
  artifact_snapshot: ArtifactSnapshot.optional(),
  status: z.enum(["prepared", "dispatched", "uncertain", "artifacts_accepted", "measured", "committed", "interrupted", "failed", "cancelled"]),
}).strict();
export type DurableAttempt = z.infer<typeof DurableAttempt>;
const DispatchIntent = z.object({
  invocation_id: z.string().min(1), unit_key: z.string().min(1),
  idempotency_key: z.string().min(1),
  effect: z.enum(["isolated", "provider_read", "model", "remote_job"]),
  at: z.string().datetime(),
}).strict();
export type DispatchEffect = z.infer<typeof DispatchIntent>["effect"];
export type AttemptTicket = { attempt: DurableAttempt; lease: Lease };

export class AttemptProtocolError extends Error {
  constructor(readonly code: "lease_held" | "claim_held" | "stale_inputs" | "stale_worker" | "requires_reconciliation" | "identity_conflict" | "operator_requested",
    message: string) { super(message); this.name = "AttemptProtocolError"; }
}

function clock(now: number, ttl?: number): string {
  if (!Number.isSafeInteger(now) || now < 0 || (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl <= 0)))
    throw new Error("Invalid attempt clock or lease TTL");
  return new Date(now + (ttl ?? 0)).toISOString();
}

export function assertAttemptFence(tx: ExecutionTransaction, ticket: AttemptTicket, now: number): DurableAttempt {
  clock(now);
  const attempt = DurableAttempt.parse(tx.get("attempts", ticket.attempt.invocation_id).value);
  if (attempt.unit_key !== ticket.attempt.unit_key || attempt.idempotency_key !== ticket.attempt.idempotency_key
    || attempt.input_revision !== ticket.attempt.input_revision || attempt.input_digest !== ticket.attempt.input_digest
    || attempt.artifact_snapshot?.digest !== ticket.attempt.artifact_snapshot?.digest)
    throw new AttemptProtocolError("identity_conflict", "Attempt ticket does not match its durable identity");
  const held = Lease.safeParse(tx.get("leases", attempt.unit_key).value);
  if (!held.success || held.data.token !== ticket.lease.token || held.data.generation !== ticket.lease.generation
    || held.data.invocation_id !== attempt.invocation_id || Date.parse(held.data.lease_expires_at) <= now)
    throw new AttemptProtocolError("stale_worker", "Attempt ownership expired or was superseded");
  const inputs = tx.get("units", attempt.unit_key);
  if (inputs.revision !== attempt.input_revision || UnitInputs.parse(inputs.value).input_digest !== attempt.input_digest)
    throw new AttemptProtocolError("stale_inputs", "Attempt inputs changed; regenerate work against the accepted revision");
  if (attempt.artifact_snapshot && !artifactSnapshotIsCurrent(tx, attempt.artifact_snapshot))
    throw new AttemptProtocolError("stale_inputs", "Accepted artifact dependencies or output bases changed; rematerialize the task");
  return attempt;
}

/** New backend protocol under qualification. Not selected by the existing
 * file-backed engine. Owns no scheduling decisions or application semantics. */
export class TransactionalAttempts {
  constructor(private readonly store: ExecutionStore) {}

  setInputs(unitKey: string, expectedRevision: number, inputDigest: string, artifactSnapshot?: ArtifactSnapshot): number {
    const value = UnitInputs.parse({ input_digest: inputDigest, ...(artifactSnapshot ? { artifact_snapshot: artifactSnapshot } : {}) });
    return this.store.transaction(tx => {
      if (value.artifact_snapshot && (value.artifact_snapshot.unit_key !== unitKey || !artifactSnapshotIsCurrent(tx, value.artifact_snapshot)))
        throw new AttemptProtocolError("stale_inputs", "Input snapshot is not current for this unit");
      return tx.put("units", unitKey, expectedRevision, value);
    });
  }

  prepare(input: {
    unitKey: string; invocationId: string; idempotencyKey: string; inputRevision: number;
    inputDigest: string; owner: string; now: number; ttlMs: number;
  }): AttemptTicket {
    return this.store.transaction(tx => this.prepareInTransaction(tx, input));
  }

  /** Bind inputs and prepare atomically. A competing live owner or uncertain
   * earlier dispatch rolls back the new binding as well as claim/lease writes. */
  prepareWithInputs(input: {
    unitKey: string; invocationId: string; idempotencyKey: string; inputDigest: string;
    artifactSnapshot: ArtifactSnapshot; owner: string; now: number; ttlMs: number;
  }): AttemptTicket {
    const value = UnitInputs.parse({ input_digest: input.inputDigest, artifact_snapshot: input.artifactSnapshot });
    return this.store.transaction(tx => {
      if (value.artifact_snapshot!.unit_key !== input.unitKey || !artifactSnapshotIsCurrent(tx, value.artifact_snapshot!))
        throw new AttemptProtocolError("stale_inputs", "Input snapshot is not current for this unit");
      const current = tx.get("units", input.unitKey);
      const previous = current.value === null ? null : UnitInputs.parse(current.value);
      const same = previous?.input_digest === value.input_digest && previous?.artifact_snapshot?.digest === value.artifact_snapshot?.digest;
      const inputRevision = same ? current.revision : tx.put("units", input.unitKey, current.revision, value);
      return this.prepareInTransaction(tx, { ...input, inputRevision });
    });
  }

  private prepareInTransaction(tx: ExecutionTransaction, input: {
    unitKey: string; invocationId: string; idempotencyKey: string; inputRevision: number;
    inputDigest: string; owner: string; now: number; ttlMs: number;
  }): AttemptTicket {
    const at = clock(input.now);
    const expires = clock(input.now, input.ttlMs);
    assertOperatorAllowsDispatch(tx);
    const inputs = tx.get("units", input.unitKey);
    const storedInputs = UnitInputs.parse(inputs.value);
    if (inputs.revision !== input.inputRevision || storedInputs.input_digest !== input.inputDigest
      || (storedInputs.artifact_snapshot && !artifactSnapshotIsCurrent(tx, storedInputs.artifact_snapshot)))
      throw new AttemptProtocolError("stale_inputs", "Prepared input revision is not current");
    const attempt = DurableAttempt.parse({ invocation_id: input.invocationId, unit_key: input.unitKey,
      idempotency_key: input.idempotencyKey, input_revision: input.inputRevision,
      input_digest: input.inputDigest, status: "prepared",
      ...(storedInputs.artifact_snapshot ? { artifact_snapshot: storedInputs.artifact_snapshot } : {}) });
    const claimed = tx.get("claims", input.idempotencyKey);
    if (claimed.value !== null && Claim.parse(claimed.value).invocation_id !== input.invocationId)
      throw new AttemptProtocolError("claim_held", "This work identity is already claimed by another invocation");
    const previous = tx.get("attempts", input.invocationId);
    if (previous.value !== null) {
      const existing = DurableAttempt.parse(previous.value);
      if (existing.unit_key !== input.unitKey || existing.idempotency_key !== input.idempotencyKey
        || existing.input_revision !== input.inputRevision || existing.input_digest !== input.inputDigest)
        throw new AttemptProtocolError("identity_conflict", "Invocation identity cannot be rebound to different work");
      if (existing.status !== "prepared")
        throw new AttemptProtocolError("requires_reconciliation", "Invocation has already crossed the dispatch boundary; inspect its durable outcome");
    }
    const leaseRecord = tx.get("leases", input.unitKey);
    const held = leaseRecord.value === null ? null : Lease.parse(leaseRecord.value);
    if (held && Date.parse(held.lease_expires_at) > input.now) {
      if (held.lease_owner === input.owner && held.invocation_id === input.invocationId && previous.value !== null)
        return { attempt: DurableAttempt.parse(previous.value), lease: held };
      throw new AttemptProtocolError("lease_held", "Unit has another live attempt owner");
    }
    // The active unit pointer outlives lease release/takeover, so changing
    // idempotency inputs cannot hide an uncertain provider request.
    const active = tx.get<{ invocation_id: string }>("controls", `active:${input.unitKey}`);
    if (active.value !== null && active.value.invocation_id !== input.invocationId) {
      const older = DurableAttempt.parse(tx.get("attempts", active.value.invocation_id).value);
      if (older.status === "dispatched" || older.status === "uncertain")
        throw new AttemptProtocolError("requires_reconciliation", "An earlier invocation has uncertain effects, even if its input key changed");
    }
    const lease = Lease.parse({ unit_key: input.unitKey, lease_owner: input.owner,
      invocation_id: input.invocationId, generation: leaseRecord.revision + 1,
      token: crypto.randomUUID(), lease_expires_at: expires, last_progress_at: at });
    if (claimed.value === null) tx.put("claims", input.idempotencyKey, claimed.revision,
      Claim.parse({ idempotency_key: input.idempotencyKey, invocation_id: input.invocationId, claimed_at: at }));
    tx.put("leases", input.unitKey, leaseRecord.revision, lease);
    if (previous.value === null) {
      tx.put("attempts", input.invocationId, previous.revision, attempt);
      tx.append("attempt_transitions", input.unitKey, AttemptTransition.parse({
        invocation_id: input.invocationId, idempotency_key: input.idempotencyKey,
        unit_key: input.unitKey, to: "prepared", at,
      }));
    }
    tx.put("controls", `active:${input.unitKey}`, active.revision, { invocation_id: input.invocationId });
    return { attempt, lease };
  }

  /** Persist intent BEFORE the adapter dispatches. A second call never grants
   * permission to dispatch again; absence of an acknowledgement is uncertainty,
   * not evidence that a provider did not process the request. */
  markDispatch(ticket: AttemptTicket, effect: DispatchEffect, now: number): void {
    const intent = DispatchIntent.parse({ invocation_id: ticket.attempt.invocation_id,
      unit_key: ticket.attempt.unit_key, idempotency_key: ticket.attempt.idempotency_key, effect, at: clock(now) });
    this.store.transaction(tx => {
      assertOperatorAllowsDispatch(tx);
      const attempt = assertAttemptFence(tx, ticket, now);
      const record = tx.get("attempts", attempt.invocation_id);
      const existing = tx.get("dispatch_intents", attempt.invocation_id);
      if (attempt.status !== "prepared" || existing.value !== null)
        throw new AttemptProtocolError("requires_reconciliation", "Dispatch permission was already consumed; do not blindly repeat the external call");
      markBudgetDispatched(tx, attempt.invocation_id, effect === "model");
      tx.put("dispatch_intents", attempt.invocation_id, existing.revision, intent);
      tx.put("attempts", attempt.invocation_id, record.revision, { ...attempt, status: "dispatched" });
      tx.append("attempt_transitions", attempt.unit_key, AttemptTransition.parse({
        invocation_id: attempt.invocation_id, idempotency_key: attempt.idempotency_key,
        unit_key: attempt.unit_key, to: "dispatched", at: intent.at,
      }));
    });
  }

  renew(ticket: AttemptTicket, progressSequence: number, ttlMs: number, now: number): Lease {
    const expiry = clock(now, ttlMs);
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(progressSequence);
    return this.store.transaction(tx => {
      const record = tx.get("leases", ticket.attempt.unit_key);
      const held = Lease.parse(record.value);
      if (held.token !== ticket.lease.token || held.generation !== ticket.lease.generation
        || held.invocation_id !== ticket.attempt.invocation_id || Date.parse(held.lease_expires_at) <= now)
        throw new AttemptProtocolError("stale_worker", "Cannot renew expired or superseded attempt ownership");
      const advanced = progressSequence > held.progress_sequence;
      const renewed = Lease.parse({ ...held, lease_expires_at: expiry,
        progress_sequence: Math.max(progressSequence, held.progress_sequence),
        renewals_without_progress: advanced ? 0 : held.renewals_without_progress + 1,
        last_progress_at: advanced ? clock(now) : held.last_progress_at });
      tx.put("leases", held.unit_key, record.revision, renewed);
      return renewed;
    });
  }

  release(ticket: AttemptTicket): void {
    this.store.transaction(tx => {
      const record = tx.get("leases", ticket.attempt.unit_key);
      if (record.value === null) return;
      const held = Lease.parse(record.value);
      if (held.token !== ticket.lease.token || held.generation !== ticket.lease.generation)
        throw new AttemptProtocolError("stale_worker", "Cannot release superseded attempt ownership");
      tx.put("leases", held.unit_key, record.revision, null);
    });
  }

  /** Recover ONLY unfinished accepted work, with new ownership. Neither a
   * failed intellectual gate nor an uncertain external call is made successful. */
  restoreAccepted(input: { invocationId: string; unit: EffectUnit; inputDigest: string;
    owner: string; now: number; ttlMs: number }): { ticket: AttemptTicket; receipt: ArtifactReceipt } {
    const expiry = clock(input.now, input.ttlMs);
    return this.store.transaction(tx => {
      const record = tx.get("attempts", input.invocationId);
      const attempt = DurableAttempt.parse(record.value);
      if (attempt.unit_key !== input.unit.unitKey || attempt.input_digest !== input.inputDigest
        || !attempt.artifact_snapshot || !snapshotGrantMatches(attempt.artifact_snapshot, input.unit))
        throw new AttemptProtocolError("identity_conflict", "Restoration must match the original input identity and grant");
      if (attempt.status !== "artifacts_accepted" && attempt.status !== "measured")
        throw new AttemptProtocolError("requires_reconciliation", "Only unfinished accepted work can resume; inspect completed, failed or uncertain outcomes");
      const receipt = ArtifactReceipt.parse(tx.get("acceptance_receipts", input.invocationId).value);
      if (receipt.invocation_id !== attempt.invocation_id || receipt.unit_key !== attempt.unit_key
        || receipt.input_revision !== attempt.input_revision || receipt.input_digest !== attempt.input_digest
        || receipt.artifact_input_digest !== attempt.artifact_snapshot.digest)
        throw new AttemptProtocolError("identity_conflict", "Restoration receipt does not match the attempt");
      const binding = tx.get("units", attempt.unit_key);
      if (binding.revision !== attempt.input_revision || UnitInputs.parse(binding.value).input_digest !== attempt.input_digest
        || !artifactSnapshotIsCurrent(tx, advanceArtifactSnapshot(attempt.artifact_snapshot, receipt.changes)))
        throw new AttemptProtocolError("stale_inputs", "Accepted revisions changed; do not replay or silently accept stale work");
      const active = tx.get<{ invocation_id: string }>("controls", `active:${attempt.unit_key}`).value;
      const claim = Claim.parse(tx.get("claims", attempt.idempotency_key).value);
      if (active?.invocation_id !== attempt.invocation_id || claim.invocation_id !== attempt.invocation_id)
        throw new AttemptProtocolError("identity_conflict", "Restoration claim or active attempt no longer matches");
      const leaseRecord = tx.get("leases", attempt.unit_key);
      const held = leaseRecord.value === null ? null : Lease.parse(leaseRecord.value);
      if (held && Date.parse(held.lease_expires_at) > input.now)
        throw new AttemptProtocolError("lease_held", "Accepted attempt still has a live owner; wait or reconcile its confirmed loss");
      const lease = Lease.parse({ unit_key: attempt.unit_key, lease_owner: input.owner,
        invocation_id: attempt.invocation_id, generation: leaseRecord.revision + 1, token: crypto.randomUUID(),
        lease_expires_at: expiry, last_progress_at: clock(input.now) });
      const resumed = DurableAttempt.parse({ ...attempt, status: "artifacts_accepted" });
      tx.put("leases", attempt.unit_key, leaseRecord.revision, lease);
      tx.put("attempts", attempt.invocation_id, record.revision, resumed);
      tx.append("attempt_transitions", attempt.unit_key, AttemptTransition.parse({
        invocation_id: attempt.invocation_id, idempotency_key: attempt.idempotency_key,
        unit_key: attempt.unit_key, to: "applied", at: clock(input.now), applied_effects: receipt.changes.map(change => change.path),
        detail: "Restored accepted revisions for post-effect validation; worker dispatch was not replayed",
      }));
      tx.append("events", "run", { type: "accepted_attempt_restored", invocation_id: attempt.invocation_id, unit_key: attempt.unit_key });
      return { ticket: { attempt: resumed, lease }, receipt };
    });
  }

  /** Finalize the existing contract cycle, never infer quality from a receipt.
   * Unconfirmed external dispatch remains uncertain even when the worker exits. */
  transition(ticket: AttemptTicket, to: "measured" | "committed" | "interrupted" | "failed" | "cancelled",
    extra: Record<string, unknown>, now: number): void {
    const at = clock(now);
    this.store.transaction(tx => {
      const record = tx.get("attempts", ticket.attempt.invocation_id);
      const attempt = DurableAttempt.parse(record.value);
      if (attempt.unit_key !== ticket.attempt.unit_key || attempt.idempotency_key !== ticket.attempt.idempotency_key
        || attempt.input_revision !== ticket.attempt.input_revision || attempt.input_digest !== ticket.attempt.input_digest
        || attempt.artifact_snapshot?.digest !== ticket.attempt.artifact_snapshot?.digest)
        throw new AttemptProtocolError("identity_conflict", "Terminal attempt identity mismatch");
      if (attempt.status === to) return;
      if (["committed", "failed", "cancelled", "interrupted"].includes(attempt.status))
        throw new AttemptProtocolError("identity_conflict", "Attempt already has a different terminal outcome");
      const lease = Lease.parse(tx.get("leases", attempt.unit_key).value);
      if (lease.token !== ticket.lease.token || lease.generation !== ticket.lease.generation || lease.invocation_id !== attempt.invocation_id)
        throw new AttemptProtocolError("stale_worker", "Terminal attempt ownership was superseded");
      const receipt = tx.get("acceptance_receipts", attempt.invocation_id);
      if (to === "measured" || to === "committed") {
        if (Date.parse(lease.lease_expires_at) <= now) throw new AttemptProtocolError("stale_worker", "Cannot finalize expired attempt ownership");
        if (receipt.value === null) throw new Error("Contract finalization requires an accepted artifact receipt");
        const accepted = ArtifactReceipt.parse(receipt.value);
        if (accepted.invocation_id !== attempt.invocation_id || accepted.unit_key !== attempt.unit_key
          || accepted.input_revision !== attempt.input_revision || accepted.input_digest !== attempt.input_digest
          || accepted.artifact_input_digest !== attempt.artifact_snapshot?.digest)
          throw new AttemptProtocolError("identity_conflict", "Contract receipt does not match the attempt");
        const inputs = tx.get("units", attempt.unit_key);
        if (inputs.revision !== attempt.input_revision || UnitInputs.parse(inputs.value).input_digest !== attempt.input_digest)
          throw new AttemptProtocolError("stale_inputs", "Unit inputs changed before contract finalization");
        if (attempt.artifact_snapshot) {
          if (!artifactSnapshotIsCurrent(tx, advanceArtifactSnapshot(attempt.artifact_snapshot, accepted.changes)))
            throw new AttemptProtocolError("stale_inputs", "Accepted revisions changed before contract finalization");
        }
      }
      const intent = tx.get("dispatch_intents", attempt.invocation_id);
      const external = intent.value !== null && DispatchIntent.parse(intent.value).effect !== "isolated";
      const uncertain = external && receipt.value === null && ["failed", "cancelled", "interrupted"].includes(to);
      const status = uncertain ? "uncertain" : to;
      const transition = AttemptTransition.parse({ ...extra, invocation_id: attempt.invocation_id,
        idempotency_key: attempt.idempotency_key, unit_key: attempt.unit_key, to: status, at,
        ...(uncertain ? { detail: `Worker terminated as ${to}; external dispatch effects require reconciliation` } : {}) });
      tx.put("attempts", attempt.invocation_id, record.revision, { ...attempt, status });
      tx.append("attempt_transitions", attempt.unit_key, transition);
    });
  }
}
