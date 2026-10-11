import { matchesEnvelope } from "../schema.js";
import { failpoint } from "./failpoints.js";
import { acceptedSnapshotDigest } from "./accepted-snapshot.js";
import type { StageRunResult } from "./runtimes/base.js";
import { appendTransition, claimIdempotencyKey, idempotencyKey, RUNNER_ID } from "./attempts.js";
import { clearCommitManifest, commitEffects, diffTaskWorkspace, validateDiff } from "./effects.js";
import {
  acquireLease, releaseLease, startHeartbeat, withLeaseFence,
} from "./leases.js";
import type { ContractOutcome, ExecutionOutcome } from "./outcomes.js";
import { createTaskWorkspace, destroyTaskWorkspace, type TaskWorkspace } from "./task-workspace.js";
import { beginAcceptedTransaction, type AcceptedExecutionBackend, type AcceptedTransactionResources } from "./accepted-contract-cycle.js";
import { ArtifactAcceptance } from "./artifact-acceptance.js";
import { stageTaskArtifacts } from "./artifact-task-effects.js";
import { AttemptProtocolError } from "./transactional-attempts.js";

/** What a unit declares it does to the workspace. */
export type EffectDeclaration = {
  unitKey: string;
  reads: string[];
  writes: string[];
  owns: string[];
  outputs: string[];
};

/** True when a unit has anything to isolate.
 *
 * A unit that declares no envelope and no reads has nothing to protect and
 * nothing to protect the workspace from, so materializing an empty copy for it
 * would only hide its inputs. */
export function declaresEffects(unit: Partial<EffectDeclaration> & { kind?: string }): boolean {
  return unit.kind === "mutation"
    // A measurement is isolated for the opposite reason to a mutation: not to
    // contain what it writes, but to fix what it READS. Run in the canonical
    // workspace it observes whatever else is in flight, and the value it
    // reports is not the value of the state the attempt produced.
    || unit.kind === "measurement"
    || (unit.owns?.length ?? 0) > 0
    || (unit.writes?.length ?? 0) > 0;
}

export type Transaction = {
  workspace: TaskWorkspace;
  token: string;
  invocationId: string;
  idempotencyKey: string;
  stopHeartbeat: () => Promise<void>;
  unit: EffectDeclaration;
  /** Exactly one persistence backend owns this attempt. Under qualification. */
  accepted?: AcceptedTransactionResources;
  /** Set by endTransaction. A transaction has exactly one terminal transition;
   * without this flag a caller that ends it explicitly and a `finally` that
   * ends it again would journal two, and the second would describe a
   * transaction that no longer held anything. */
  settled?: boolean;
};

/** The terminal states a transaction can reach. Every opened transaction
 * reaches exactly one of them. */
export type TransactionTerminal = "committed" | "interrupted" | "cancelled" | "failed" | "measured";

/** The idempotency key an attempt will claim.
 *
 * Exported because recovery has to ask "is the interrupted attempt in the
 * journal the SAME work I am about to start?", and answering that by
 * re-deriving the formula somewhere else is how the two copies drift apart. */
export function transactionKey(
  unitKey: string,
  context: { objective: string; strategy: string; attempt: number; snapshotId: string },
): string {
  return idempotencyKey(unitKey, context.objective,
    `${context.strategy}#${context.attempt}`, context.snapshotId);
}

export type BeginResult =
  | { started: true; transaction: Transaction }
  | { started: false; outcome: ContractOutcome; detail: string };

/** Opens the transaction a mutation runs inside.
 *
 * Everything a worker touches happens in an isolated copy, so what it changed
 * is a decision the engine makes at commit time rather than a fact it tries to
 * reconstruct afterwards. The lease is taken before the workspace exists, and
 * the heartbeat starts with it, so a long unit does not lose its claim for
 * being quiet. */
export async function beginTransaction(
  workspaceDir: string, unit: EffectDeclaration,
  context: {
    invocationId: string; snapshotId: string; owner: string;
    objective: string; strategy: string;
    /** The attempt number this transaction belongs to.
     *
     * Part of the key, because a deliberate retry is intentionally doing the
     * work again while a crash-resume is not. The attempt counter is durable,
     * so a resume recomputes the same key and correctly finds the existing
     * claim; a retry increments it and gets a new one. Without this, the second
     * attempt of any unit refused itself as already claimed. */
    attempt: number;
    leaseTtlMs?: number;
    acceptedBackend?: AcceptedExecutionBackend;
  },
): Promise<BeginResult> {
  const key = transactionKey(unit.unitKey, context);
  if (context.acceptedBackend) {
    try {
      return { started: true, transaction: await beginAcceptedTransaction(workspaceDir, unit, context, key, context.acceptedBackend) };
    } catch (error) {
      if (error instanceof AttemptProtocolError) return { started: false,
        outcome: error.code === "stale_inputs" || error.code === "operator_requested" ? "operator_required" : "requires_reconciliation", detail: error.message };
      throw error;
    }
  }
  // Consulted BEFORE anything runs. A key that is only computed prevents
  // nothing; this is what stops a resumed run from repeating paid work.
  if (await claimIdempotencyKey(workspaceDir, key, context.invocationId) === "already_claimed") {
    return { started: false, outcome: "requires_reconciliation",
      detail: `${unit.unitKey} was already attempted under a different invocation` };
  }

  // The lease records WHICH attempt it is held for. Recovery asks "is the
  // attempt that left these effects still running?", and a lease naming only
  // its owner cannot answer that question.
  const lease = await acquireLease(workspaceDir, unit.unitKey, context.owner,
    context.leaseTtlMs ?? 900_000, Date.now(), context.invocationId);
  if (lease.status !== "acquired") {
    return { started: false, outcome: "requires_reconciliation",
      detail: `${unit.unitKey} is leased by another worker` };
  }
  const token = lease.lease!.token;
  const stopHeartbeat = startHeartbeat(workspaceDir, unit.unitKey, token, 30_000);

  try {
    await journal(workspaceDir, unit, context.invocationId, key, "prepared");
    const workspace = await createTaskWorkspace(workspaceDir, unit, {
      invocationId: context.invocationId, snapshotId: context.snapshotId,
    });
    await journal(workspaceDir, unit, context.invocationId, key, "dispatched");
    return { started: true, transaction: { workspace, token, invocationId: context.invocationId, idempotencyKey: key, stopHeartbeat, unit } };
  } catch (error) {
    // A failure materializing the workspace must not leave the unit locked by a
    // process that has already given up.
    await stopHeartbeat();
    await releaseLease(workspaceDir, unit.unitKey, token).catch(() => {});
    throw error;
  }
}

export type CommitResult =
  | { committed: string[] }
  | { violation: ContractOutcome; undeclared: string[] };

/** Validates what the worker changed and commits only if it stayed inside its
 * envelope. A rejected diff commits nothing, including its valid half: an
 * attempt that broke its declaration has not earned any of its changes. */
export async function commitTransaction(
  workspaceDir: string, transaction: Transaction,
  /** What the attempt read, recorded with its accepted snapshot. */
  snapshotReads?: readonly string[],
): Promise<CommitResult> {
  const diff = await diffTaskWorkspace(transaction.workspace, transaction.unit);
  const violation = validateDiff(diff, transaction.unit);
  if (violation) {
    await journal(workspaceDir, transaction.unit, transaction.invocationId, transaction.idempotencyKey,
      "failed", { detail: `${violation}: ${diff.undeclared.join(", ")}` }, transaction.accepted);
    return { violation, undeclared: diff.undeclared };
  }
  if (transaction.accepted) {
    const { backend, ticket } = transaction.accepted;
    if (ticket.attempt.artifact_snapshot?.digest !== transaction.workspace.artifactSnapshot?.digest)
      throw new Error("Task materialization differs from its durable attempt snapshot");
    const changes = await stageTaskArtifacts(backend.revisions, transaction.workspace, transaction.unit);
    const receipt = await new ArtifactAcceptance(backend.store, backend.revisions, Date.now).accept(ticket, changes, transaction.unit);
    return { committed: receipt.changes.map(change => change.path) };
  }
  // The check and the commit are ONE operation. Verifying the token and then
  // committing leaves exactly the window the fence exists to close: the lease
  // can expire, a successor can take over, and the old worker commits anyway
  // on top of it. Held under the lease lock, a takeover cannot land in between.
  const committed = await withLeaseFence(
    workspaceDir, transaction.unit.unitKey, transaction.token,
    () => commitEffects(workspaceDir, transaction.workspace, diff, { keepManifest: true, snapshotReads }));
  failpoint("files-committed", transaction.unit.unitKey);
  // Journaled while the complete manifest still stands. Startup recovery that
  // finds a complete manifest records `applied` itself, so landed effects are
  // never left looking like an attempt that may have applied nothing.
  const accepted = snapshotReads ? { accepted_digest: await acceptedSnapshotDigest(workspaceDir, snapshotReads, committed) } : {};
  await journal(workspaceDir, transaction.unit, transaction.invocationId, transaction.idempotencyKey,
    "applied", { applied_effects: committed, ...accepted });
  await clearCommitManifest(workspaceDir, transaction.invocationId);
  failpoint("applied", transaction.unit.unitKey);
  return { committed };
}

/** Records the terminal state and releases everything the transaction held. */
export async function endTransaction(
  workspaceDir: string, transaction: Transaction,
  to: TransactionTerminal,
  extra: Record<string, unknown> = {},
  onWarning?: (message: string) => void,
): Promise<void> {
  if (transaction.settled) return;
  transaction.settled = true;
  try {
    await journal(workspaceDir, transaction.unit, transaction.invocationId, transaction.idempotencyKey, to, extra, transaction.accepted);
  } finally {
    // Cleanup is not conditional on the journal write succeeding. Ordered
    // after it, a failed terminal journal left the lease held, the heartbeat
    // running and the task workspace on disk — with `settled` already set, so
    // nothing could ever release them. The journal error still propagates;
    // it just no longer takes the resources with it.
    await transaction.stopHeartbeat();
    // A release failure leaves the unit locked until its lease expires, which
    // an operator needs to hear about rather than discover ten minutes later.
    await Promise.resolve().then(() => transaction.accepted
      ? transaction.accepted.protocol.release(transaction.accepted.ticket)
      : releaseLease(workspaceDir, transaction.unit.unitKey, transaction.token)).catch((error: unknown) => {
      onWarning?.(`could not release the lease for ${transaction.unit.unitKey}: ${
        error instanceof Error ? error.message : String(error)}`);
    });
    await destroyTaskWorkspace(transaction.workspace).catch((error: unknown) => {
      onWarning?.(`could not remove the task workspace for ${transaction.unit.unitKey}: ${
        error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** Records a non-terminal transition on an open transaction.
 *
 * The lifecycle is prepared -> dispatched -> applied -> measured -> committed.
 * Skipping the middle transitions left a journal that could say an attempt
 * started and finished but not what it had done by the time it stopped. */
export async function journalTransition(
  workspaceDir: string, transaction: Transaction, to: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await journal(workspaceDir, transaction.unit, transaction.invocationId, transaction.idempotencyKey, to, extra, transaction.accepted);
}

async function journal(
  workspaceDir: string, unit: EffectDeclaration, invocationId: string, key: string,
  to: string, extra: Record<string, unknown> = {},
  accepted?: AcceptedTransactionResources,
): Promise<void> {
  if (accepted) {
    if (!["measured", "committed", "interrupted", "cancelled", "failed"].includes(to))
      throw new Error("Attempt preparation, dispatch and acceptance own their journal transitions");
    accepted.protocol.transition(accepted.ticket, to as TransactionTerminal, {
      intended_effects: unit.writes, runner_id: RUNNER_ID, ...extra,
    }, Date.now());
    return;
  }
  await appendTransition(workspaceDir, {
    invocation_id: invocationId, idempotency_key: key, unit_key: unit.unitKey,
    to, at: new Date().toISOString(), intended_effects: unit.writes, applied_effects: [],
    runner_id: RUNNER_ID, ...extra,
  } as Parameters<typeof appendTransition>[1]);
}

/** Only what actually happened. A worker outcome is not a claim about quality:
 * a unit that ran perfectly while its gate stayed shut is `completed` here and
 * unmet on the contract axis. */
export function toExecutionOutcome(result: StageRunResult): ExecutionOutcome {
  if (result.outcome === "success") return "completed";
  if (result.outcome === "timeout") return "timeout";
  if (result.outcome === "cancelled") return "cancelled";
  // Every shape of "the provider would not serve us" is an infrastructure
  // interruption, not a strategy that was tried and did not work, and must
  // never consume an objective's attempt budget.
  if (result.outcome === "rate_limited" || result.outcome === "budget_exceeded") return "quota_exhausted";
  return "failed";
}

export { matchesEnvelope };
